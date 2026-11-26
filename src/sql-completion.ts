import { ifNotIn, pickedCompletion } from '@codemirror/autocomplete';
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { keywordCompletionSource, PostgreSQL } from '@codemirror/lang-sql';
import type { SQLDialect } from '@codemirror/lang-sql';
import { syntaxTree } from '@codemirror/language';
import { StateField, type EditorState } from '@codemirror/state';

const commonFunctions = [
  'count', 'sum', 'avg', 'max', 'min', 'coalesce', 'concat', 'round', 'cast', 'now',
  'lower', 'upper', 'length', 'substring', 'trim', 'replace', 'nullif', 'abs',
  'row_number', 'rank', 'dense_rank', 'lag', 'lead',
];
const statementStarts = ['select', 'with', 'insert', 'update', 'delete', 'create', 'alter', 'drop', 'explain', 'begin', 'commit'];
const aggregates = ['count', 'sum', 'avg', 'max', 'min'];
// What can follow a table reference in FROM/JOIN, most common first.
const afterTable = ['where', 'join', 'left', 'inner', 'right', 'cross', 'order', 'group', 'limit', 'full', 'natural', 'union', 'having', 'as'];
const nextWords: Record<string, string[]> = {
  order: ['by'], group: ['by'], partition: ['by'], insert: ['into'], delete: ['from'],
  left: ['join', 'outer'], right: ['join', 'outer'], inner: ['join'], outer: ['join'],
  is: ['null', 'not'], union: ['all', 'select'], create: ['table', 'index', 'view'],
  alter: ['table'],
};

// Learn only from explicit picks in this editor. A few picks can break a plausible tie,
// but never outweigh a strong syntax cue or an exact spelling.
export const functionPicks = StateField.define<ReadonlyMap<string, number>>({
  create: () => new Map(),
  update(previous, transaction) {
    const pick = transaction.annotation(pickedCompletion);
    if (pick?.type !== 'function') return previous;
    const label = pick.label.toLowerCase();
    const uses = previous.get(label) ?? 0;
    return uses >= 5 ? previous : new Map(previous).set(label, uses + 1);
  },
});

function prefixCase(prefix: string) {
  if (prefix === prefix.toLowerCase()) return 'lower';
  if (prefix === prefix.toUpperCase()) return 'upper';
  return /^[A-Z]/.test(prefix) ? 'capitalized' : 'lower';
}

function caseCompletions(result: CompletionResult, context: CompletionContext,
  from = result.from, to = result.to ?? context.pos): CompletionResult {
  const casing = prefixCase(context.state.sliceDoc(from, to));
  const validFor = result.validFor;
  const validPrefix = (text: string, start: number, end: number, state: EditorState) => typeof validFor === 'function'
    ? validFor(text, start, end, state)
    : validFor !== undefined && text.match(validFor)?.[0] === text;

  return {
    ...result, from, to,
    options: casing === 'lower' ? result.options : result.options.map(option => ({
      ...option,
      label: casing === 'upper' ? option.label.toUpperCase() : option.label[0].toUpperCase() + option.label.slice(1),
    })),
    validFor: (text, start, end, state) => prefixCase(text) === casing && validPrefix(text, start, end, state),
    update: (_current, start, end, next) => validPrefix(next.state.sliceDoc(start, end), start, end, next.state)
      ? caseCompletions(result, next, start, end) : null,
  };
}

export function nearbySyntax(context: CompletionContext, from: number) {
  const { state, pos } = context;
  const tree = syntaxTree(state);
  let statement = tree.topNode.childBefore(pos);
  while (statement && statement.name.endsWith('Comment')) statement = statement.prevSibling;
  const previous: string[] = [];
  let clause = '';
  let call = '';
  if (statement?.name !== 'Statement') return { previous, clause, call, expression: false };

  // Completed parenthesized expressions are one token. Descend only into the
  // parentheses containing the cursor, so an earlier subquery cannot set our clause.
  let scope = statement;
  for (;;) {
    const child = scope.childBefore(pos);
    if (child?.name !== 'Parens' || (child.to <= pos && !child.lastChild?.type.isError)) break;
    scope = child;
  }
  const args = scope.childAfter(pos);
  if (args?.name === 'Parens') {
    let argument = args.firstChild?.nextSibling;
    while (argument?.name.endsWith('Comment')) argument = argument.nextSibling;
    const next = args.nextSibling;
    if (next?.name === 'Keyword' && state.sliceDoc(next.from, next.to).toLowerCase() === 'over') call = 'window';
    else if (argument?.name === 'Operator' && state.sliceDoc(argument.from, argument.to) === '*') call = 'star';
    else call = args.getChild('Punctuation') ? 'multiple' : 'call';
  }

  let node = scope.childBefore(from);
  while (node && previous.length < 80) {
    if (node.name === ';') break;
    if (node.name === '(' && !clause && scope.parent) {
      // In an ordinary function call the outer clause still matters.
      previous.push('(');
      node = scope.prevSibling;
      scope = scope.parent;
      continue;
    }
    if (!node.name.endsWith('Comment') && !node.type.isError) {
      const token = /^(Keyword|Operator|Punctuation)$/.test(node.name)
        ? state.sliceDoc(node.from, node.to).toLowerCase() : '_';
      previous.push(token);
      if (/^(select|from|join|on|where|having|order|group|limit|set|values|returning)$/.test(token)) {
        clause = token;
        break;
      }
    }
    node = node.prevSibling;
  }
  const [last] = previous;
  const projectionStar = last === '*' && ['select', ',', 'distinct'].includes(previous[1]);
  const expression = !!call || (!!clause && !projectionStar && !['from', 'join', 'limit'].includes(clause) &&
    /^(select|distinct|all|where|having|on|set|values|returning|by|and|or|when|then|else|[(,=<>!+*/%-]+)$/.test(last));
  return { previous, clause, call, expression };
}

export function sqlCompletion(dialect: SQLDialect): CompletionSource {
  const keywords = keywordCompletionSource(dialect);
  const functions = [...commonFunctions, ...(dialect === PostgreSQL
    ? ['date_trunc', 'string_agg', 'array_agg', 'to_char', 'extract', 'jsonb_agg']
    : ['ifnull', 'group_concat', 'date_format', 'datediff', 'if', 'json_extract'])];
  let catalog: Completion[];
  return ifNotIn(['CompositeIdentifier'], async context => {
    const result = await keywords(context);
    if (!result) return null;
    if (!catalog) {
      const byName = new Map(result.options.map(option => [option.label, option]));
      for (const label of functions) byName.set(label, { label, type: 'function', boost: -1 });
      catalog = [...byName.values()];
    }

    const { previous, clause, call, expression } = nearbySyntax(context, result.from);
    const [last] = previous;
    const predictions = new Map<string, number>();
    const prefer = (words: string[], score: number) => words.forEach((word, index) => {
      predictions.set(word, Math.max(predictions.get(word) ?? 0, score - index));
    });
    if (!last || last === 'union' || (last === 'all' && previous[1] === 'union')) prefer(statementStarts, 58);
    if (expression) {
      prefer(functions, 52);
      const openParen = previous.indexOf('(');
      const insideAggregate = openParen >= 0 && aggregates.includes(previous[openParen + 1]);
      if (insideAggregate || ['where', 'on', 'set', 'values'].includes(clause)) {
        for (const label of aggregates) predictions.delete(label);
        prefer(['coalesce', 'lower', 'upper', 'nullif'], 58);
      }
      const picks = context.state.field(functionPicks, false);
      for (const [label, count] of picks ?? []) {
        if (predictions.has(label)) predictions.set(label, predictions.get(label)! + count * 3);
      }
      if (call === 'star') prefer(['count'], 92);
      if (call === 'multiple') prefer(['coalesce', 'concat', 'round', 'nullif'], 82);
      if (call === 'window') prefer(['row_number', 'rank', 'dense_rank', 'lag', 'lead', ...aggregates], 82);
      if (last === 'where' || last === 'and' || last === 'or') prefer(['exists', 'not'], 48);
      if (last === 'select') prefer(['distinct', 'case'], 46);
      if (last === '(') prefer(['select'], 45);
    } else if (clause === 'select') {
      prefer(['from', 'as', 'over'], 58);
    } else if (clause === 'join' && last !== clause) {
      prefer(['on', 'using'], 60);
      prefer(afterTable, 50);
    } else if (clause === 'from' && last !== clause) {
      prefer(afterTable, 58);
    } else if (clause === 'on' && last !== clause) {
      prefer(['and', 'or'], 60);
      prefer(afterTable, 50);
    } else if (clause && last !== clause) {
      prefer(['and', 'or', 'order', 'group', 'limit', 'having'], 48);
    }
    if (last && Object.hasOwn(nextWords, last)) prefer(nextWords[last], 84);
    if (last === 'not' && previous[1] === 'is') prefer(['null', 'true', 'false'], 84);
    if (last === '(' && (clause === 'from' || clause === 'join' || ['in', 'as', 'exists'].includes(previous[1]))) {
      prefer(['select'], 84);
    }
    const options = catalog.map(option => {
      const boost = predictions.get(option.label);
      return boost === undefined ? option : { ...option, boost };
    });
    return caseCompletions({ ...result, options }, context);
  });
}
