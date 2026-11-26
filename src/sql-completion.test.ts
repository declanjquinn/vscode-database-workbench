import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompletionContext, pickedCompletion, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { MariaSQL, MySQL, PostgreSQL } from '@codemirror/lang-sql';
import { EditorState } from '@codemirror/state';
import { functionPicks, sqlCompletion } from './sql-completion.ts';

const source = sqlCompletion(MySQL);

async function complete(source: CompletionSource, doc: string, pos = doc.length): Promise<CompletionResult | null> {
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [MySQL.extension] });
  return await source(new CompletionContext(state, pos, false));
}

function boost(result: CompletionResult | null, label: string): number {
  assert.ok(result, `expected completions for ${label}`);
  const option = result.options.find(candidate => candidate.label.toUpperCase() === label);
  assert.ok(option, `expected ${label} in completion options`);
  return option.boost ?? 0;
}

test('matches the typed case for SQL keywords and functions', async () => {
  for (const [doc, expected] of [
    ['sel', 'select'], ['SEL', 'SELECT'], ['Sel', 'Select'],
    ['SELECT co', 'count'], ['select CO', 'COUNT'], ['select Co', 'Count'],
  ]) {
    const result = await complete(source, doc);
    const matches = result?.options.filter(option => option.label.toLowerCase() === expected.toLowerCase());
    assert.deepEqual(matches?.map(option => option.apply ?? option.label), [expected], doc);
    assert.equal(matches?.[0].label, expected, doc);
  }
});

test('updates an open completion list when typing changes its case', async () => {
  const result = await complete(source, 'S');
  assert.ok(result);
  assert.ok(result.options.some(option => option.label === 'SELECT'));
  assert.ok(result.update && typeof result.validFor === 'function');
  const state = EditorState.create({ doc: 'Se', extensions: [MySQL.extension] });
  assert.equal(result.validFor('Se', 0, 2, state), false);
  const next = result.update(result, 0, 2, new CompletionContext(state, 2, false));
  assert.ok(next);
  assert.ok(next.options.some(option => option.label === 'Select'));
  assert.equal(next.to, 2);
});

test('ranks statement-start keywords by statement context', async () => {
  const result = await complete(source, 's');
  assert.ok(boost(result, 'SELECT') > boost(result, 'SUM'));
});

test('ranks expression keywords after SELECT', async () => {
  const result = await complete(source, 'SELECT s');
  assert.ok(boost(result, 'SUM') > boost(result, 'SELECT'));
});

test('ranks function-like keywords in an expression', async () => {
  const result = await complete(source, 'SELECT co');
  assert.ok(boost(result, 'COUNT') > boost(result, 'COMMIT'));
});

test('ranks function calls from the right-side context', async () => {
  const star = await complete(source, 'SELECT co(*) FROM t', 'SELECT co'.length);
  const args = await complete(source, 'SELECT co(discount, 0) FROM t', 'SELECT co'.length);
  assert.ok(boost(star, 'COUNT') > boost(star, 'COALESCE'));
  assert.ok(boost(args, 'COALESCE') > boost(args, 'COUNT'));
});

test('ranks ORDER BY keywords over other b-prefixed keywords', async () => {
  const result = await complete(source, 'SELECT * FROM cars ORDER b');
  assert.ok(boost(result, 'BY') > boost(result, 'BETWEEN'));
});

test('ranks join modifiers after table aliases', async () => {
  for (const [doc, expected] of [
    ['select * from user l', 'left'],
    ['select * from user L', 'LEFT'],
    ['select * from user i', 'inner'],
    ['select * from user I', 'INNER'],
    ['select * from app.user as l', 'left'],
    ['select * from `user` i', 'inner'],
    ['select * from user u join orders l', 'left'],
    ['select * from user u join app.orders as i', 'inner'],
    ['select * from user u r', 'right'],
    ['select * from user u join orders o o', 'on'],
    ['select * from user u join orders o on o.id = u.id l', 'left'],
  ] as const) {
    const result = await complete(source, doc);
    assert.ok(result);
    const prefix = doc.slice(result.from).toLowerCase();
    const matches = result.options
      .filter(option => option.label.toLowerCase().startsWith(prefix))
      .sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0));
    assert.equal(matches[0]?.label, expected, doc);
  }
});

test('does not rank join modifiers in ON expressions', async () => {
  const result = await complete(source, 'select * from user u join orders on l');
  assert.ok(result);
  assert.ok(boost(result, 'LOWER') > boost(result, 'LEFT'));
});

test('suppresses completion inside literals and comments', async () => {
  assert.equal(await complete(source, "SELECT 's", 9), null);
  assert.equal(await complete(source, 'SELECT /* s */', 11), null);
  assert.equal(await complete(source, '-- s'), null);
});

test('keeps ranking scoped to the statement containing the cursor', async () => {
  const expression = await complete(source, 'SELECT s');
  const nextStatement = await complete(source, 'SELECT s; s');
  assert.ok(boost(expression, 'SUM') > boost(expression, 'SELECT'));
  assert.ok(boost(nextStatement, 'SELECT') > boost(nextStatement, 'SUM'));
});

test('learns from function picks while keeping stronger syntax cues first', async () => {
  const doc = 'SELECT co, co(*)';
  let state = EditorState.create({ doc, extensions: [MySQL.extension, functionPicks] });
  const suggestions = (pos: number) => source(new CompletionContext(state, pos, false));
  const pos = doc.indexOf(',');
  const initial = await suggestions(pos);
  assert.ok(boost(initial, 'COUNT') > boost(initial, 'COALESCE'));
  const picked = initial?.options.find(option => option.label === 'coalesce');
  assert.ok(picked);
  for (const label of ['coalesce', 'COALESCE', 'Coalesce']) {
    state = state.update({ annotations: pickedCompletion.of({ ...picked, label }) }).state;
  }
  const learned = await suggestions(pos);
  assert.ok(boost(learned, 'COALESCE') > boost(learned, 'COUNT'));
  const star = await suggestions(doc.indexOf('('));
  assert.ok(boost(star, 'COUNT') > boost(star, 'COALESCE'));
});

test('offers supplemental functions for the active SQL dialect', async () => {
  for (const dialect of [MySQL, MariaSQL, PostgreSQL]) {
    const state = EditorState.create({ doc: 'SELECT d', extensions: [dialect.extension] });
    const result = await sqlCompletion(dialect)(new CompletionContext(state, state.doc.length, false));
    const labels = result?.options.map(option => option.label);
    assert.equal(labels?.includes('date_trunc'), dialect === PostgreSQL);
    assert.equal(labels?.includes('date_format'), dialect !== PostgreSQL);
  }
});
