import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { PostgreSQL, type SQLDialect } from '@codemirror/lang-sql';
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { nearbySyntax } from './sql-completion.ts';

export interface TableReference { table: string; schema?: string }
interface Source extends TableReference { alias?: string }

const nameNode = /^(Identifier|QuotedIdentifier|CompositeIdentifier|Keyword)$/;

function unquote(text: string, dialect: SQLDialect) {
  const quote = text[0];
  if (text.length > 1 && text.endsWith(quote) && (dialect.spec.identifierQuotes ?? '"').includes(quote)) {
    return text.slice(1, -1).replaceAll(quote + quote, quote);
  }
  return dialect === PostgreSQL ? text.toLowerCase() : text; // PostgreSQL folds unquoted names.
}

function tableAt(node: SyntaxNode, state: EditorState, dialect: SQLDialect): Source | undefined {
  const text = state.sliceDoc(node.from, node.to);
  if (node.name !== 'CompositeIdentifier') return { table: unquote(text, dialect) };
  if (text.endsWith('.')) return undefined;
  const parts: string[] = [];
  for (let part = node.firstChild; part; part = part.nextSibling) {
    if (nameNode.test(part.name)) parts.push(unquote(state.sliceDoc(part.from, part.to), dialect));
  }
  const [schema, table] = parts.slice(-2);
  return table === undefined ? { table: schema } : { table, schema };
}

// shortcut: collects tables from the whole statement, subqueries included, ignoring scope; enough for suggestions.
export function tableSources(state: EditorState, pos: number, dialect: SQLDialect): Source[] {
  let statement = syntaxTree(state).topNode.childBefore(pos);
  while (statement && statement.name.endsWith('Comment')) statement = statement.prevSibling;
  if (statement?.name !== 'Statement') return [];
  const sources: Source[] = [];
  let expect: '' | 'table' | 'alias' | 'next' = '';
  let fromList = false;
  const walk = (parent: SyntaxNode) => {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node.name.endsWith('Comment') || node.type.isError) continue;
      const text = state.sliceDoc(node.from, node.to);
      const keyword = node.name === 'Keyword' ? text.toLowerCase() : '';
      if (/^(from|join|update|into)$/.test(keyword)) {
        expect = 'table';
        fromList = keyword === 'from';
      } else if (expect === 'table' && nameNode.test(node.name)) {
        const source = tableAt(node, state, dialect);
        // The host ignores lookups without a table name, so never send one.
        if (source?.table) sources.push(source);
        expect = source?.table ? 'alias' : '';
      } else if (expect === 'alias' && keyword === 'as') {
        // The alias follows.
      } else if (expect === 'alias' && /^(Identifier|QuotedIdentifier)$/.test(node.name)) {
        sources[sources.length - 1].alias = unquote(text, dialect);
        expect = 'next';
      } else if (expect && expect !== 'table' && fromList && text === ',') {
        expect = 'table';
      } else {
        expect = '';
        if (node.name === 'Parens') {
          walk(node);
          expect = '';
        }
      }
    }
  };
  walk(statement);
  return sources;
}

// Bare, these words are values: PostgreSQL reads `WHERE user = 'x'` as CURRENT_USER, not the column named user.
const valueWords = /^(?:user|current_(?:user|role|catalog|schema|date|time|timestamp)|session_user|system_user|localtime(?:stamp)?|utc_(?:date|time|timestamp)|null|true|false|default)$/i;

function quoteName(name: string, dialect: SQLDialect) {
  const plain = dialect === PostgreSQL ? /^[a-z_][a-z0-9_$]*$/ : /^[A-Za-z_][\w$]*$/;
  if (plain.test(name) && !valueWords.test(name)) return name;
  const quote = (dialect.spec.identifierQuotes ?? '"')[0];
  return quote + name.replaceAll(quote, quote + quote) + quote;
}

interface NameAt {
  from: number; // Start of the typed name, after any opening quote.
  start: number; // Start of the whole reference, including qualifier and quotes.
  qualifier?: string;
  quote?: string; // Set when the cursor is inside a quoted identifier.
  closed: boolean;
}

function nameAt(context: CompletionContext, dialect: SQLDialect): NameAt | null {
  const { state, pos } = context;
  const node = syntaxTree(state).resolveInner(pos, -1);
  if (/^(String|LineComment|BlockComment)$/.test(node.name)) return null;
  let from: number;
  let quote: string | undefined;
  let closed = false;
  if (node.name === 'QuotedIdentifier' && pos > node.from) {
    const text = state.sliceDoc(node.from, node.to);
    closed = text.length > 1 && text.endsWith(text[0]);
    if (closed && pos === node.to) return null; // Just past the closing quote.
    quote = text[0];
    from = node.from + 1;
  } else {
    from = context.matchBefore(/[\w$]+$/)?.from ?? pos;
  }
  const end = quote ? from - 1 : from;
  const qualified = state.sliceDoc(Math.max(0, end - 256), end).match(/(?:[\w$]+|`[^`]*`|"[^"]*")\.$/);
  if (!quote && !qualified && from === pos && !context.explicit) return null;
  return {
    from, start: end - (qualified?.[0].length ?? 0), quote, closed,
    qualifier: qualified ? unquote(qualified[0].slice(0, -1), dialect) : undefined,
  };
}

function nameResult(at: NameAt, dialect: SQLDialect, options: Completion[]): CompletionResult {
  const { quote } = at;
  return {
    from: at.from,
    options: options.map(option => {
      const apply = quote ? option.label.replaceAll(quote, quote + quote) + (at.closed ? '' : quote)
        : quoteName(option.label, dialect);
      return apply === option.label ? option : { ...option, apply };
    }),
    validFor: quote ? new RegExp(`^[^${quote}]*$`) : /^[\w$]*$/,
  };
}

export function columnCompletion(dialect: SQLDialect, lookup: (ref: TableReference) => Promise<string[]>): CompletionSource {
  return async context => {
    const at = nameAt(context, dialect);
    if (!at) return null;
    let sources = tableSources(context.state, context.pos, dialect);
    if (at.qualifier !== undefined) {
      const qualifier = at.qualifier.toLowerCase();
      sources = sources.filter(source => (source.alias ?? source.table).toLowerCase() === qualifier);
    } else {
      const { previous, clause, expression } = nearbySyntax(context, at.start);
      const open = previous.indexOf('(');
      const insertColumns = open >= 0 && previous[open + 2] === 'into'; // INSERT INTO t (
      if (!(expression && clause !== 'values') && !insertColumns) return null;
    }
    if (!sources.length) return null;

    const columns = await Promise.all(sources.map(source => lookup({ table: source.table, schema: source.schema })));
    const owners = new Map<string, string[]>();
    sources.forEach((source, index) => {
      for (const name of columns[index]) {
        const list = owners.get(name) ?? owners.set(name, []).get(name)!;
        list.push(source.alias ?? source.table);
      }
    });
    if (!owners.size) return null;
    // Above generic functions (52), below strong syntax cues such as COUNT(*) (92).
    return nameResult(at, dialect, [...owners].map(([label, tables]) =>
      ({ label, type: 'property', detail: tables.join(', '), boost: 60 })));
  };
}

function tablePosition(context: CompletionContext, start: number) {
  const { previous, clause } = nearbySyntax(context, start);
  const [last] = previous;
  if (!(['from', 'join', 'into', 'describe'].includes(last) || (last === 'update' && previous.length === 1) ||
    (last === 'table' && previous[1] !== 'create') || (last === ',' && clause === 'from'))) return false;
  // FROM inside parentheses names a table only in a subquery, not in EXTRACT(year FROM d).
  for (let node: SyntaxNode | null = syntaxTree(context.state).resolveInner(start, -1); node; node = node.parent) {
    if (node.name === 'Statement') return true;
    if (node.name === 'Parens') {
      let first = node.firstChild?.nextSibling;
      while (first?.name.endsWith('Comment')) first = first.nextSibling;
      return first?.name === 'Keyword' && /^(select|with)$/i.test(context.state.sliceDoc(first.from, first.to));
    }
  }
  return true;
}

export function tableCompletion(dialect: SQLDialect, lookup: (schema?: string) => Promise<string[]>): CompletionSource {
  return async context => {
    const at = nameAt(context, dialect);
    if (!at || !tablePosition(context, at.start)) return null;
    const names = await lookup(at.qualifier);
    return names.length ? nameResult(at, dialect, names.map(label => ({ label, type: 'type', boost: 60 }))) : null;
  };
}
