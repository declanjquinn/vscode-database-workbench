// Pure helpers: no vscode or driver imports, so `node --test` can run them directly.

export type Dialect = 'mysql' | 'mariadb' | 'postgres';
/** `next` starts after the delimiter, and `codeStart` skips leading whitespace and non-executable comments. */
export interface Statement { text: string; start: number; end: number; next: number; delimiter: string; codeStart: number }
export interface EditTarget {
  schema: string; table: string; columns: string[]; pk: string[];
  /** The original result includes every verifiable table column. */
  canDelete?: true;
  /** PostgreSQL relation identity from the result's RowDescription. */
  tableOid?: number;
  /** PostgreSQL attribute numbers in displayed column order. */
  columnIds?: number[];
  /** The catalog row version observed on the original SQL session before and after the SELECT. */
  postgresTableVersion?: string;
  /** Physical InnoDB table identifier observed while the result's table was locked. */
  mysqlTableId?: string;
  mysqlColumnSignatures?: string[];
  mysqlSchemaProbe?: string;
  /** Remote or production MySQL/MariaDB results require the original table proof and trigger visibility. */
  mysqlGridProof?: true;
  /** Columns whose fractional seconds are compared without trailing zeros, which a re-read drops. */
  fraction?: boolean[];
  /** A MySQL/MariaDB TIMESTAMP key column, whose text is ambiguous in a daylight-saving time zone. */
  timestampKey?: true;
}
/** Pending grid edits, keyed by row index then column index. Comes from the webview, so it is validated. */
export interface Changes {
  updates: Record<string, Record<string, string | null>>;
  inserts: Record<string, string | null>[];
  deletes: number[];
}
/** `check` re-reads and locks the row; the edit runs only if it still holds exactly `row`. */
export interface Edit { sql: string; params: unknown[]; delete?: true; check?: { sql: string; params: unknown[]; row: unknown[] } }
export const incompleteDeleteProjection = 'Deleting rows requires every column of one verified table.';

// PostgreSQL reads every non-ASCII character as an identifier character, in a dollar-quote tag too.
const DOLLAR = /\$([A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/y;
const WORD = /[A-Za-z_][\w$]*/y;
const NEXT_WORD = /\s*([A-Za-z_][\w$]*)/y;
const POSTGRES_QUOTE_GAP = /(?:[ \t\f\r\n]|--[^\r\n]*)*/y;
const lineComment = (sql: string, i: number, my: boolean) => (sql[i] === '#' && my) ||
  (sql.startsWith('--', i) && (!my || /^[\x00-\x20\x7f]?$/.test(sql[i + 2] ?? '')));
type QuoteMode = 'backslash' | 'singleBackslash' | 'literalBackslash';
const defaultQuoteMode = (dialect: Dialect): QuoteMode => dialect === 'postgres' ? 'literalBackslash' : 'backslash';

export interface QueryMarker { start: number; end: number; token?: string }
export interface QueryMarkerScan { markers: QueryMarker[]; ambiguous: boolean; canAppend: boolean }

// Match physical SQL lines. The last non-blank in the token keeps long runs of trailing blanks linear.
const QUERY_MARKER = /(?:^|(?<=\n))[ \t]*-- (?:SQL|Database) Workbench bound query(?:[ \t]+([^ \t\r\n](?:[^\r\n]*[^ \t\r\n])?))?[ \t]*(?=\r?\n|$)/gu;

// A stored program, whose BEGIN ... END body holds semicolons that belong to the definition.
function mysqlRoutine(prefix: string, dialect: Dialect, quoteMode: QuoteMode): boolean {
  const { tokens } = lexSql(prefix, dialect, quoteMode);
  const word = (i: number) => tokens[i]?.kind === 'word' ? tokens[i].lower : '';
  const symbol = (i: number, value: string) => tokens[i]?.kind === 'symbol' && tokens[i].text === value;
  const create = word(0) === 'create';
  if (!create && word(0) !== 'alter') return false;
  let i = create && word(1) === 'or' && word(2) === 'replace' ? 3 : 1;
  // The account can span several tokens (an IP host lexes as numbers), so look for the routine keyword after it.
  if (word(i) === 'definer' && symbol(i + 1, '=')) while (i < tokens.length && !['procedure', 'function', 'trigger', 'event', 'aggregate'].includes(word(i))) i++;
  if (create && word(i) === 'aggregate') i++;
  return create ? ['procedure', 'function', 'trigger', 'event'].includes(word(i)) : word(i) === 'event';
}

export function splitStatements(sql: string, dialect: Dialect): Statement[] {
  return splitWithQuoteMode(sql, dialect, defaultQuoteMode(dialect));
}

/** Accept a statement boundary only when every supported mode agrees. A running statement can change the next one's mode. */
export function splitForExecution(sql: string, dialect: Dialect): { statements: Statement[]; ambiguousAt?: number } {
  const statements = splitStatements(sql, dialect);
  if (!/\\['"]/.test(sql)) return { statements };
  const alternatives: QuoteMode[] = dialect === 'postgres' ? ['backslash'] : ['literalBackslash', 'singleBackslash'];
  let ambiguousAt: number | undefined;
  for (const mode of alternatives) {
    const other = splitWithQuoteMode(sql, dialect, mode);
    const length = Math.min(ambiguousAt ?? Infinity, Math.max(statements.length, other.length));
    for (let i = 0; i < length; i++) {
      const a = statements[i], b = other[i];
      if (!a || !b || a.start !== b.start || a.end !== b.end || a.next !== b.next ||
        a.delimiter !== b.delimiter || a.codeStart !== b.codeStart) {
        ambiguousAt = i;
        break;
      }
    }
  }
  return { statements, ambiguousAt };
}

// shortcut: block keywords are counted, not parsed. An unquoted identifier named `begin` or `end` inside a routine body
// miscounts and splits the routine; uncertainSplit makes Run Statement refuse after any stored program or block that is
// not wrapped in DELIMITER. Upgrade to a parser if that refusal gets in the way often.
function splitWithQuoteMode(sql: string, dialect: Dialect, quoteMode: QuoteMode): Statement[] {
  const my = dialect === 'mysql' || dialect === 'mariadb', n = sql.length, out: Statement[] = [];
  let i = 0, start = 0;
  let codeStart: number | undefined;
  let delimiter = ';', depth = 0, parentheses = 0, prev = '';
  const push = (end: number, next: number) => {
    if (codeStart !== undefined) {
      const raw = sql.slice(start, end), text = raw.trim(), from = start + raw.length - raw.trimStart().length;
      out.push({ text, start: from, end: from + text.length, next, delimiter, codeStart });
    }
    start = next;
    codeStart = undefined;
    depth = 0;
    parentheses = 0;
    prev = '';
  };
  const nextWord = (at: number) => {
    // Comments can sit between BEGIN and NOT ATOMIC or ATOMIC.
    while (true) {
      while (/\s/.test(sql[at] ?? '')) at++;
      const e = skip(sql, at, dialect);
      if (e < 0 || !/^(--|#|\/\*)/.test(sql.slice(at, at + 2))) break;
      at = e;
    }
    NEXT_WORD.lastIndex = at;
    return NEXT_WORD.exec(sql)?.[1].toLowerCase();
  };
  while (i < n) {
    const c = sql[i];
    if (sql.startsWith(delimiter, i) && ((!depth && !parentheses) || delimiter !== ';')) {
      push(i, i + delimiter.length);
      i = start;
      continue;
    }
    // The mysql client's DELIMITER command, alone on its line, changes what ends a statement.
    if (my && codeStart === undefined && /^delimiter[ \t]/i.test(sql.slice(i, i + 10)) && !sql.slice(sql.lastIndexOf('\n', i - 1) + 1, i).trim()) {
      const e = sql.indexOf('\n', i), lineEnd = e < 0 ? n : e;
      const next = /^delimiter[ \t]+(\S+)/i.exec(sql.slice(i, lineEnd))?.[1];
      if (next) {
        delimiter = next;
        push(i, lineEnd);
        i = lineEnd;
        continue;
      }
    }
    const e = skip(sql, i, dialect, quoteMode);
    if (e >= 0) {
      // Strings are code, and so is a versioned comment, which MySQL runs as a statement; other comments are not.
      if ((c !== '-' && c !== '#' && c !== '/') || (my && c === '/' && (sql[i + 2] === '!' || sql.startsWith('M!', i + 2)))) {
        codeStart ??= i;
      }
      i = e;
      continue;
    }
    // PostgreSQL rule actions can contain semicolons inside their enclosing parentheses.
    if (!my && c === '(') parentheses++;
    if (!my && c === ')' && parentheses) parentheses--;
    if (/[A-Za-z_]/.test(c) && !/[\w$.]/.test(sql[i - 1] ?? '')) {
      WORD.lastIndex = i;
      let word = WORD.exec(sql)![0];
      // A custom delimiter ends the statement even inside a word, as in `END$$`.
      if (delimiter !== ';' && word.includes(delimiter)) word = word.slice(0, word.indexOf(delimiter));
      const w = word.toLowerCase();
      if (prev !== 'as') {
        // MySQL: a routine body or MariaDB's BEGIN NOT ATOMIC. PostgreSQL: a BEGIN ATOMIC function body.
        if (w === 'begin' && (depth || (my
          ? mysqlRoutine(sql.slice(start, i), dialect, quoteMode) || (codeStart === undefined && nextWord(i + 5) === 'not')
          : nextWord(i + 5) === 'atomic'))) depth++;
        else if (depth && w === 'case' && prev !== 'end') depth++;
        else if (depth && w === 'end' && !(my && /^(if|loop|while|repeat|for)$/.test(nextWord(i + 3) ?? ''))) depth--;
      }
      prev = w;
      codeStart ??= i;
      i += word.length;
      continue;
    }
    if (!/\s/.test(c)) codeStart ??= i;
    i++;
  }
  push(n, n);
  return out;
}

function quoteEscapes(quote: string, postgresPrefix: string | undefined, postgres: boolean, mode: QuoteMode): boolean {
  if (postgres) return quote === "'" && (postgresPrefix === 'e' || (!postgresPrefix && mode === 'backslash'));
  return quote !== '`' && (mode === 'backslash' || (mode === 'singleBackslash' && quote === "'"));
}

function postgresQuotePrefix(sql: string, i: number): string | undefined {
  return /(?:^|[^\w$\u0080-￿])([ebx]|u&)$/i.exec(sql.slice(Math.max(0, i - 3), i))?.[1].toLowerCase();
}

/** End of the comment, string or quoted name that starts at `i`, or -1 if none starts there. */
function skip(sql: string, i: number, dialect: Dialect, quoteMode: QuoteMode = defaultQuoteMode(dialect), unclosedEnd = sql.length): number {
  const my = dialect !== 'postgres', c = sql[i], n = sql.length;
  if (lineComment(sql, i, my)) {
    const e = sql.indexOf('\n', i);
    return e < 0 ? n : e;
  }
  if (c === '/' && sql[i + 1] === '*') {
    if (my) {
      const e = sql.indexOf('*/', i + 2);
      return e < 0 ? unclosedEnd : e + 2;
    }
    // PostgreSQL block comments nest, so a commented-out block can hold /* ... */ comments of its own.
    let depth = 0;
    while (i < n) {
      if (sql.startsWith('/*', i)) { depth++; i += 2; }
      else if (sql.startsWith('*/', i)) { i += 2; if (!--depth) return i; }
      else i++;
    }
    return unclosedEnd;
  }
  if (c === "'" || c === '"' || (my && c === '`')) {
    const pgString = !my && c === "'";
    const prefix = pgString ? postgresQuotePrefix(sql, i) : undefined;
    const escapes = quoteEscapes(c, prefix, !my, quoteMode);
    for (let j = i + 1; j < n; j++) {
      if (escapes && sql[j] === '\\') { j++; continue; }
      if (sql[j] !== c) continue;
      if (sql[j + 1] === c && prefix !== 'b' && prefix !== 'x') { j++; continue; }
      // A PostgreSQL line continuation inherits the first string's quoting rules, including explicit E strings.
      if (pgString && /[ \t\f\r\n-]/.test(sql[j + 1] ?? '')) {
        POSTGRES_QUOTE_GAP.lastIndex = j + 1;
        const gap = POSTGRES_QUOTE_GAP.exec(sql)![0];
        if (sql[POSTGRES_QUOTE_GAP.lastIndex] === c && /[\r\n]/.test(gap)) { j = POSTGRES_QUOTE_GAP.lastIndex; continue; }
      }
      return j + 1;
    }
    return unclosedEnd;
  }
  if (!my && c === '$' && !/[\w$\u0080-￿]/.test(sql[i - 1] ?? '')) {
    DOLLAR.lastIndex = i;
    const tag = DOLLAR.exec(sql)?.[0];
    if (tag) {
      const e = sql.indexOf(tag, i + tag.length);
      return e < 0 ? unclosedEnd : e + tag.length;
    }
  }
  return -1;
}

export function sameQueryMarkers(a: QueryMarker[], b: QueryMarker[]): boolean {
  // Both scans refer to the same document snapshot.
  return a.length === b.length && a.every((marker, i) => marker.start === b[i].start);
}

// MariaDB's MSSQL mode quotes an identifier with brackets and doubles a closing bracket inside it.
function bracketNameEnd(sql: string, start: number): number {
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] !== ']') continue;
    if (sql[i + 1] !== ']') return i + 1;
    i++;
  }
  return sql.length + 1;
}

function markersForMode(sql: string, dialect: Dialect, mode: QuoteMode, candidates: QueryMarker[], forInsertion: boolean, bracketNames = false): QueryMarkerScan {
  const markers: QueryMarker[] = [];
  let next = 0;
  for (let i = 0; i < sql.length && (forInsertion || next < candidates.length);) {
    const candidate = candidates[next];
    if (candidate?.start === i) {
      markers.push(candidate);
      next++;
      i = candidate.end;
      continue;
    }
    const end = bracketNames && sql[i] === '[' ? bracketNameEnd(sql, i) : skip(sql, i, dialect, mode, sql.length + 1);
    if (end > sql.length) return { markers, ambiguous: next < candidates.length, canAppend: false };
    if (end < 0) { i++; continue; }
    while (next < candidates.length && candidates[next].start < end) next++;
    i = end;
  }
  return { markers, ambiguous: false, canAppend: forInsertion };
}

/** Only recognize markers outside quoted text in every applicable SQL mode. */
export function queryMarkerScan(sql: string, dialect?: Dialect, forInsertion = false): QueryMarkerScan {
  const candidates = Array.from(sql.matchAll(QUERY_MARKER), m => ({ start: m.index, end: m.index + m[0].length, token: m[1] }));
  if (!candidates.length && !forInsertion) return { markers: [], ambiguous: false, canAppend: false };
  const dialects = dialect ? [dialect] : (['mysql', 'postgres'] as const);
  const hasEscapedQuote = /\\['"]/.test(sql);
  const scans = dialects.flatMap(d => {
    const modes: QuoteMode[] = [defaultQuoteMode(d)];
    if (hasEscapedQuote) {
      if (d === 'postgres') modes.push('backslash');
      else modes.push('literalBackslash', 'singleBackslash');
    }
    const scans = modes.map(mode => markersForMode(sql, d, mode, candidates, forInsertion));
    if (d !== 'postgres' && sql.includes('[')) {
      for (const mode of modes) scans.push(markersForMode(sql, d, mode, candidates, forInsertion, true));
    }
    return scans;
  });
  const markers = scans[0].markers;
  if (scans.some(s => s.ambiguous || !sameQueryMarkers(s.markers, markers))) return { markers: [], ambiguous: true, canAppend: false };
  return { markers, ambiguous: false, canAppend: scans.every(s => s.canAppend) };
}

/** `sql` with comments, strings and quoted names blanked out. */
function code(sql: string, dialect: Dialect): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const e = skip(sql, i, dialect);
    if (e >= 0) {
      out += ' ';
      i = e;
      continue;
    }
    out += sql[i++];
  }
  return out;
}

/** The statement the cursor is in, from its leading comments to just past its delimiter, or later on that line past only
 * blanks or a comment. Anywhere else, such as a blank line between or after statements, none: Run Statement must not guess. */
export function statementAt(stmts: Statement[], offset: number, sql: string, dialect: Dialect = 'mysql'): Statement | undefined {
  const lineEnd = sql.indexOf('\n', offset);
  // A blank line is in a statement only within its text: `start` can be the previous statement's same-line comment, and a
  // final statement without a delimiter has `next` at the end of the file.
  const blank = !/\S/.test(sql.slice(sql.lastIndexOf('\n', offset - 1) + 1, lineEnd < 0 ? undefined : lineEnd));
  const i = stmts.findLastIndex(s => s.end < offset), s = stmts[i], next = stmts[i + 1];
  // The next statement's range starts at its leading comments; it starts for the cursor at its first code.
  const nextCode = next?.codeStart ?? Infinity;
  if (s && offset < nextCode && (offset <= s.next ? !blank : /^[^\S\n]*$/.test(code(sql.slice(s.next, offset), dialect)))) return s;
  return stmts.find((s, i) => s.start <= offset && offset <= s.next && offset < (stmts[i + 1]?.start ?? Infinity) &&
    (!blank || (s.codeStart <= offset && offset <= s.end)));
}

/**
 * Whether Run Statement cannot trust the split up to `stmts[index]`: an earlier statement in the same run of `;`-ended
 * statements starts a stored program or compound block. Block keywords are counted, not parsed, so a later piece could
 * be a statement from inside its body, or a bare PostgreSQL END that commits. The piece that starts the block is safe
 * to run: cut short, it is a syntax error.
 */
export function uncertainSplit(stmts: Statement[], index: number, dialect: Dialect): boolean {
  if (stmts[index]?.delimiter !== ';') return false;
  for (let j = index - 1; j >= 0 && stmts[j].delimiter === ';'; j--) if (opensBlock(stmts[j].text, dialect)) return true;
  return false;
}

function opensBlock(text: string, dialect: Dialect): boolean {
  const { tokens, executable } = lexSql(text, dialect);
  const word = (i: number) => tokens[i]?.kind === 'word' ? tokens[i].lower : '';
  if (dialect === 'postgres') return tokens.some((_, i) => word(i) === 'begin' && word(i + 1) === 'atomic');
  if (executable) return true; // An executable comment can hold any of it.
  const s = identifier(tokens[0]) && isSymbol(tokens[1], ':') ? 2 : 0; // a label
  // MariaDB compound statements, and Oracle-mode blocks; a transaction's BEGIN [WORK] opens nothing.
  if (word(s) === 'begin') return tokens.length > s + 1 && word(s + 1) !== 'work';
  if (['if', 'case', 'loop', 'while', 'repeat', 'for', 'declare'].includes(word(s))) return true;
  const kinds = ['procedure', 'function', 'trigger', 'event', 'package'];
  let k = word(1) === 'or' && word(2) === 'replace' ? 3 : 1;
  if (word(k) === 'definer') while (k < tokens.length && ![...kinds, 'aggregate', 'view'].includes(word(k))) k++;
  if (word(k) === 'aggregate') k++;
  return ['create', 'alter'].includes(word(0)) && kinds.includes(word(k));
}

const LEADING = /^(\s|--[^\n]*(\n|$)|#[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/;

export function triggerSqlPreview(sql: string): string {
  // Splitting re-lexes the statement at each `begin`, so a long body from the server could stall the extension host.
  if (sql.length > 16_384) return sql;
  const statement = sql.replace(LEADING, '');
  const open = /^BEGIN\b[ \t]*(?:\r\n?|\n)?/i.exec(statement);
  if (!open) return sql;

  const body = statement.slice(open[0].length);
  const last = splitStatements(body, 'mysql').at(-1);
  if (!last) return sql;
  const closing = last.text.replace(LEADING, '');
  if (!/^END\b/i.test(closing) || closing.slice(3).replace(LEADING, '')) return sql;

  const prefix = sql.slice(0, sql.length - statement.length).trimStart();
  const end = last.end - closing.length;
  const suffix = body.slice(end + 3).replace(/^\s*;/, '');
  return (prefix + body.slice(0, end) + suffix).trimEnd();
}

type SqlToken = { kind: 'word' | 'quoted' | 'number' | 'literal' | 'symbol'; text: string; lower: string };
type LexedSql = { tokens: SqlToken[]; uncertain: boolean; executable: boolean };

const identifier = (t: SqlToken | undefined): boolean => t?.kind === 'word' || t?.kind === 'quoted';
const lower = (t: SqlToken | undefined) => t?.lower ?? '';
const isSymbol = (t: SqlToken | undefined, value: string) => t?.kind === 'symbol' && t.text === value;

/** A small safety lexer; malformed or unterminated input is marked uncertain. */
function lexSql(sql: string, dialect: Dialect, quoteMode: QuoteMode = defaultQuoteMode(dialect)): LexedSql {
  const tokens: SqlToken[] = [];
  const my = dialect !== 'postgres';
  let uncertain = false, executable = false;
  const push = (kind: SqlToken['kind'], text: string) => tokens.push({ kind, text, lower: text.toLowerCase() });
  const quotedEnd = (i: number, quote: string, backslash: boolean) => {
    for (let j = i + 1; j < sql.length; j++) {
      if (sql[j] === '\\') {
        // MySQL's NO_BACKSLASH_ESCAPES and PostgreSQL's standard_conforming_strings are
        // connection settings; do not guess which mode the query will use.
        uncertain = true;
        if (backslash) { j++; continue; }
      }
      if (sql[j] !== quote) continue;
      if (sql[j + 1] === quote) { j++; continue; }
      return j + 1;
    }
    uncertain = true;
    return sql.length;
  };
  const blockEnd = (i: number) => {
    if (my) {
      for (let j = i + 2; j < sql.length; j++) {
        if (sql.startsWith('/*', j)) uncertain = true;
        if (sql.startsWith('*/', j)) return j + 2;
      }
      uncertain = true;
      return sql.length;
    }
    let depth = 0;
    for (let j = i; j < sql.length;) {
      if (sql.startsWith('/*', j)) { depth++; j += 2; }
      else if (sql.startsWith('*/', j)) { j += 2; if (!--depth) return j; }
      else j++;
    }
    uncertain = true;
    return sql.length;
  };
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (lineComment(sql, i, my)) {
      const e = sql.indexOf('\n', i);
      const cr = sql.indexOf('\r', i);
      if (cr >= 0 && (e < 0 || cr < e) && sql[cr + 1] !== '\n') uncertain = true;
      if (my && c === '-' && /^[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]$/.test(sql[i + 2] ?? '')) uncertain = true;
      i = e < 0 ? sql.length : e;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      // A MariaDB server can be saved as MySQL, so /*M! counts on both.
      if (sql[i + 2] === '!' || (my && sql.startsWith('M!', i + 2))) executable = true;
      if (sql[i + 2] === '+') uncertain = true; // Optimizer hints can change server settings for this statement.
      i = blockEnd(i);
      continue;
    }
    if (c === "'" || (c === '"' && my)) {
      const e = quotedEnd(i, c, quoteEscapes(c, my ? undefined : postgresQuotePrefix(sql, i), !my, quoteMode));
      push('literal', sql.slice(i, e));
      i = e;
      continue;
    }
    if (c === '"' || (c === '`' && my)) {
      const e = quotedEnd(i, c, false);
      push('quoted', sql.slice(i + 1, Math.max(i + 1, e - 1)));
      i = e;
      continue;
    }
    if (!my && c === '$' && !/[\w$\u0080-￿]/.test(sql[i - 1] ?? '')) {
      DOLLAR.lastIndex = i;
      const tag = DOLLAR.exec(sql)?.[0];
      if (tag) {
        const e = sql.indexOf(tag, i + tag.length);
        if (e < 0) { uncertain = true; push('literal', sql.slice(i)); i = sql.length; }
        else { push('literal', sql.slice(i, e + tag.length)); i = e + tag.length; }
        continue;
      }
    }
    // The servers may read non-ASCII characters as part of an identifier, even when JavaScript sees whitespace.
    if (/[^\t\n\r\x20-\x7e]/.test(c)) uncertain = true;
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z_]/.test(c) || (c === '$' && /[A-Za-z_]/.test(sql[i + 1] ?? ''))) {
      const m = /^[A-Za-z_$][\w$]*/.exec(sql.slice(i))!;
      push('word', m[0]);
      i += m[0].length;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
      if (m) { push('number', m[0]); i += m[0].length; continue; }
    }
    push('symbol', c);
    i++;
  }
  return { tokens, uncertain, executable };
}

function cteBody(tokens: SqlToken[], at: number): boolean {
  if (lower(tokens[0]) !== 'with' || lower(tokens[at - 1]) !== 'as' || !identifier(tokens[at - 2])) return false;
  // A CTE name is unqualified and its AS is before the main SELECT. This is the only
  // parenthesized query we permit while classifying a read-only WITH statement.
  let depth = 0;
  for (const token of tokens.slice(0, at)) {
    if (!depth && lower(token) === 'select') return false;
    if (token.text === '(') depth++;
    else if (token.text === ')') depth--;
  }
  return depth === 0;
}

/** Any function-like or otherwise uncertain parenthesized expression requires confirmation. */
function hasUnknownFunctionCall(tokens: SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== '(') continue;
    if (cteBody(tokens, i)) continue;
    return true;
  }
  return false;
}

function hasLockingClause(tokens: SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (lower(tokens[i]) === 'for' || (lower(tokens[i]) === 'lock' && lower(tokens[i + 1]) === 'in')) return true;
  }
  return false;
}

function hasMultipleStatements(tokens: SqlToken[]): boolean {
  return tokens.some((t, i) => t.kind === 'symbol' && t.text === ';' && i < tokens.length - 1);
}

const dataChange = new Set(['insert', 'update', 'delete', 'merge']);
function selectShape({ tokens, executable, uncertain }: LexedSql): boolean {
  if (uncertain || executable || hasMultipleStatements(tokens) || tokens[0]?.kind !== 'word') return false;
  if (tokens.some(t => t.kind === 'word' && t.lower === 'into')) return false;
  return tokens[0].lower === 'select' || (tokens[0].lower === 'with' &&
    !tokens.some(t => t.kind === 'word' && dataChange.has(t.lower)));
}

/** Recognizes the SELECT forms understood by the safety lexer. */
export const isSelect = (stmt: string, dialect: Dialect) => selectShape(lexSql(stmt, dialect));

/** Statements that look read-only to the lexer, before engine-specific confirmation rules. */
export const readsOnly = (stmt: string, dialect: Dialect): boolean => {
  const lexed = lexSql(stmt, dialect);
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(lexed.tokens) || hasUnknownFunctionCall(lexed.tokens) || hasLockingClause(lexed.tokens)) return false;
  // An Oracle-mode MariaDB sequence can advance without a function call, even on a profile labeled MySQL.
  if (dialect !== 'postgres' && lexed.tokens.some((token, i) => token.kind === 'symbol' && token.text === '.' &&
    /^(?:nextval|"nextval")$/i.test(lexed.tokens[i + 1]?.text ?? ''))) return false;
  // MySQL's := assigns a user variable, even inside SHOW ... WHERE.
  if (dialect !== 'postgres' && lexed.tokens.some(token => isSymbol(token, ':'))) return false;
  const first = lexed.tokens[0];
  return selectShape(lexed) || (first?.kind === 'word' && (first.lower === 'show' || first.lower === 'use'));
};

/** Relations can invoke code through views. PostgreSQL casts and operators can as well. */
export function requiresProductionConfirmation(sql: string, dialect: Dialect): boolean {
  if (!readsOnly(sql, dialect)) return true;
  const { tokens } = lexSql(sql, dialect);
  if (lower(tokens[0]) === 'show' || (dialect !== 'postgres' && lower(tokens[0]) === 'use')) return false;
  if (lower(tokens[0]) !== 'select') return true;
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  for (let i = 1; i < tokens.length; i++) {
    const value = tokens[i];
    if (value.kind !== 'number' && value.kind !== 'literal' && !['true', 'false', 'null'].includes(lower(value))) return true;
    if (lower(tokens[i + 1]) === 'as' && identifier(tokens[i + 2])) i += 2;
    if (++i === tokens.length) return false;
    if (!isSymbol(tokens[i], ',')) return true;
  }
  return true;
}

const clauseWords = new Set([
  'where', 'order', 'limit', 'offset', 'fetch', 'for', 'union', 'intersect', 'except', 'group', 'having',
  'window', 'qualify', 'returning', 'join', 'left', 'right', 'full', 'cross', 'natural', 'on', 'using',
]);

/** Only a direct projection of one named table can establish row identity for grid edits. */
export function editableRelation(sql: string, dialect: Dialect): { schema?: string; table: string } | undefined {
  const { tokens, uncertain, executable } = lexSql(sql, dialect);
  // MySQL verification uses prepared-statement commands that can change session diagnostics before the SELECT.
  if (dialect !== 'postgres' && tokens.some(token => isSymbol(token, '@'))) return;
  if (uncertain || executable || hasMultipleStatements(tokens)) return;
  if (tokens.at(-1)?.kind === 'symbol' && tokens.at(-1)?.text === ';') tokens.pop();
  const keyword = (t: SqlToken | undefined) => t?.kind === 'word' ? t.lower : '';
  const nameOf = (t: SqlToken) => {
    if (t.kind !== 'quoted') return dialect === 'postgres' ? t.lower : t.text;
    const quote = dialect === 'postgres' ? '"' : '`';
    return t.text.replaceAll(quote + quote, quote);
  };
  const columnKey = (t: SqlToken) => dialect === 'postgres' ? nameOf(t) : nameOf(t).toLowerCase();
  if (keyword(tokens[0]) !== 'select' || ['distinct', 'all'].includes(keyword(tokens[1]))) return;
  const from = tokens.findIndex(t => keyword(t) === 'from');
  if (from <= 1) return;

  let index = from + 1;
  let table = tokens[index++];
  if (!identifier(table)) return;
  let schema: string | undefined;
  if (isSymbol(tokens[index], '.')) {
    schema = nameOf(table);
    table = tokens[++index];
    if (!identifier(table)) return;
    index++;
  }
  let alias = table;
  if (keyword(tokens[index]) === 'as') {
    alias = tokens[++index];
    if (!identifier(alias)) return;
    index++;
  } else if (identifier(tokens[index]) && !clauseWords.has(keyword(tokens[index]))) {
    alias = tokens[index++];
  }

  const suffix = tokens.slice(index);
  if (suffix.length) {
    const first = keyword(suffix[0]);
    if (!(first === 'where' || (first === 'order' && keyword(suffix[1]) === 'by') ||
      ['limit', 'offset', 'fetch'].includes(first))) return;
    if (suffix.some(t => isSymbol(t, '(') || isSymbol(t, ')') || complexClause.has(keyword(t)))) return;
  }

  const sources = new Set<string>(), outputs = new Set<string>();
  for (let i = 1; i < from;) {
    let source = tokens[i++];
    if (isSymbol(tokens[i], '.')) {
      if (!identifier(source) || columnKey(source) !== columnKey(alias)) return;
      source = tokens[++i];
      i++;
    }
    if (isSymbol(source, '*')) {
      if (sources.size || i !== from) return;
      break;
    }
    if (!identifier(source) || sources.has(columnKey(source))) return;
    sources.add(columnKey(source));
    let output = source;
    if (keyword(tokens[i]) === 'as') {
      output = tokens[++i];
      if (i >= from || !identifier(output)) return;
      i++;
    } else if (i < from && identifier(tokens[i])) {
      output = tokens[i++];
    }
    if (outputs.has(columnKey(output))) return;
    outputs.add(columnKey(output));
    if (i !== from && (!isSymbol(tokens[i++], ',') || i === from)) return;
  }
  return schema === undefined ? { table: nameOf(table) } : { schema, table: nameOf(table) };
}

const complexClause = new Set(['from', 'select', 'union', 'intersect', 'except', 'join', 'left', 'right', 'full',
  'cross', 'natural', 'group', 'having', 'window', 'qualify', 'returning', 'for', 'lock']);

export const isEditableSelect = (sql: string, dialect: Dialect) => editableRelation(sql, dialect) !== undefined;

/** PostgreSQL transaction-control statements need no schema preflight before the next user query. */
export function isTransactionControl(sql: string, dialect: Dialect): boolean {
  const lexed = lexSql(sql, dialect), ts = lexed.tokens;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(ts) || !ts.length) return false;
  const first = lower(ts[0]), second = lower(ts[1]), third = lower(ts[2]);
  // COMMIT/ROLLBACK PREPARED finish another, two-phase transaction, so its database must be probed.
  if (second === 'prepared') return false;
  if (['begin', 'commit', 'end', 'rollback', 'abort', 'savepoint', 'release'].includes(first)) return true;
  if (first === 'start' && second === 'transaction') return true;
  return first === 'set' && (second === 'transaction' ||
    (second === 'local' && third === 'transaction') || (second === 'session' && third === 'characteristics'));
}

/** PostgreSQL can report its ASCII encoding name or restore UTF-8 without returning database text. */
export function postgresEncodingCommand(sql: string): 'show' | 'restore' | undefined {
  const { tokens, uncertain, executable } = lexSql(sql, 'postgres');
  if (uncertain || executable || tokens.some(token => token.kind === 'quoted')) return;
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  const command = tokens.map(token => token.lower).join(' ');
  if (command === 'show client_encoding') return 'show';
  if (/^set (?:(?:local|session) )?(?:client_encoding (?:to|=)|names) (?:utf8|unicode|'utf-?8'|'unicode')$/.test(command)) return 'restore';
}

/** A successful COMMIT/END closes the user's transaction; ROLLBACK is intentionally not included. */
export function commitsTransaction(sql: string, dialect: Dialect): boolean {
  const lexed = lexSql(sql, dialect), ts = lexed.tokens;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(ts)) return false;
  return lower(ts[0]) === 'commit' || lower(ts[0]) === 'end' || (lower(ts[0]) === 'prepare' && lower(ts[1]) === 'transaction');
}

/** Finish a PostgreSQL transaction without leaving a new or prepared transaction behind. */
export function endsPostgresTransaction(sql: string): boolean {
  const { tokens, executable, uncertain } = lexSql(sql, 'postgres');
  if (executable || uncertain || hasMultipleStatements(tokens)) return false;
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  if (tokens.some(token => token.kind !== 'word')) return false;
  return /^(?:commit|end|rollback|abort)(?: (?:work|transaction))?(?: and no chain)?$/.test(tokens.map(token => token.lower).join(' '));
}

/** USE, SET, RESET or DISCARD: the statement may have moved the session to another schema. */
export const setsSession = (stmt: string, dialect: Dialect): boolean => {
  const s = code(stmt, dialect).trimStart();
  const pgTransactionSetting = dialect === 'postgres' &&
    /^(set\s+(transaction|local\s+transaction|session\s+characteristics))\b/i.test(s);
  return !pgTransactionSetting && (/^(use|set|reset|discard)\b/i.test(s) ||
    (dialect === 'postgres' && /^(commit|rollback|abort|end)\b/i.test(s)));
};

export function selectFrom(schema: string, table: string, columns: string[], quote: (name: string) => string): string {
  const names = columns.map(quote);
  const projection = names.length > 1 ? '\n  ' + names.join(',\n  ') : ' ' + (names[0] ?? '*');
  return `SELECT${projection}\nFROM ${quote(schema)}.${quote(table)}`;
}

/** Turn grid changes into parameterised statements. `rows` are the original result rows, used for the WHERE. */
export function buildEdits(
  t: EditTarget, rows: unknown[][], ch: Changes, quote: (id: string) => string, ph: (i: number) => string,
): Edit[] {
  const table = `${quote(t.schema)}.${quote(t.table)}`;
  const col = (k: string) => {
    const name = t.columns[Number(k)];
    if (name === undefined) throw new Error(`Invalid column index ${k}`);
    return quote(name);
  };
  const val = (v: unknown) => {
    if (v !== null && typeof v !== 'string') throw new Error('Invalid cell value');
    return v;
  };
  // A bare PostgreSQL = follows the search path, where another role can plant one for varchar keys (CVE-2018-1058).
  const eq = t.tableOid ? 'OPERATOR(pg_catalog.=)' : '=';
  const where = (i: number, from: number) => {
    const row = rows[i];
    if (!row) throw new Error(`Invalid row index ${i}`);
    return {
      sql: t.pk.map((k, j) => `${quote(k)} ${eq} ${ph(from + j)}`).join(' AND '),
      params: t.pk.map(k => row[t.columns.indexOf(k)]),
    };
  };
  // Every shown column, so a row edited elsewhere, or a self-join row whose cells come from two rows, is caught.
  const check = (i: number, oid?: number) => {
    const w = where(i, 1);
    const columns = t.columns.map(quote);
    if (oid) columns.push('tableoid');
    return { sql: `SELECT ${columns.join(', ')} FROM ${table} WHERE ${w.sql} LIMIT 2 FOR UPDATE`,
      params: w.params, row: oid ? [...rows[i], String(oid)] : rows[i] };
  };
  const out: Edit[] = [], deleted = new Set(ch.deletes);
  if (deleted.size && !t.canDelete) throw new Error(incompleteDeleteProjection);
  for (const i of deleted) {
    const w = where(i, 1);
    // Detect a same-key child row during the check, and direct the write to the verified parent only.
    out.push({ sql: `DELETE FROM ${t.tableOid ? 'ONLY ' : ''}${table} WHERE ${w.sql}`,
      params: w.params, delete: true, check: check(i, t.tableOid) });
  }
  for (const [i, cells] of Object.entries(ch.updates)) {
    const keys = Object.keys(cells);
    if (deleted.has(Number(i)) || !keys.length) continue;
    const w = where(Number(i), keys.length + 1);
    const set = keys.map((k, j) => `${col(k)} = ${ph(j + 1)}`).join(', ');
    out.push({ sql: `UPDATE ${t.tableOid ? 'ONLY ' : ''}${table} SET ${set} WHERE ${w.sql}`,
      params: [...keys.map(k => val(cells[k])), ...w.params], check: check(Number(i), t.tableOid) });
  }
  for (const cells of ch.inserts) {
    const keys = Object.keys(cells);
    if (!keys.length) throw new Error('A new row has no values. Enter a value in it or delete it before applying.');
    out.push({
      sql: `INSERT INTO ${table} (${keys.map(col).join(', ')}) VALUES (${keys.map((_, j) => ph(j + 1)).join(', ')})`,
      params: keys.map(k => val(cells[k])),
    });
  }
  return out;
}

/** A database value as grid text. null stays null so the grid can show a NULL badge. */
export const show = (v: unknown): string | null =>
  v == null ? null
  : Buffer.isBuffer(v) ? (v.length <= 64 ? '0x' + v.toString('hex') : `BLOB (${v.length} bytes)`)
  : typeof v === 'object' ? JSON.stringify(v)
  : String(v);

// No nested quantifiers: a long run of digits that fails to match must not backtrack quadratically.
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const formulaGuard = (part: string) => {
  // Spreadsheets can ignore leading control characters, so they cannot hide a formula either.
  const value = part.replace(/^[\s\0-\x1f]+/, '').replace(/[;\t]$/, ''); // a part ends with the separator that follows it
  return /^[\t\r]/.test(part) || (/^[=+\-@]/.test(value) && !NUMBER.test(value)) ? `'${part}` : part;
};
// A cell a spreadsheet would run as a formula gets a leading ', so exported data cannot run commands. Numbers stay.
// A spreadsheet that splits on ';' or tab starts a cell after each of them, so each such part is guarded too.
const csvCell = (v: string | null) => {
  if (v == null) return '';
  if (!v) return '""'; // An empty string, unlike NULL, is a quoted empty field.
  v = formulaGuard(v).split(/(?<=[;\t])/).map((part, i) => i ? formulaGuard(part) : part).join('');
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};
export const toCsv = (rows: unknown[][]): string => rows.map(row => row.map(value =>
  csvCell(Buffer.isBuffer(value) ? '0x' + value.toString('hex') : show(value))).join(',')).join('\r\n');
