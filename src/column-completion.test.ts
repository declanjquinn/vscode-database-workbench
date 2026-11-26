import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { MySQL, PostgreSQL, type SQLDialect } from '@codemirror/lang-sql';
import { EditorState } from '@codemirror/state';
import { columnCompletion, tableCompletion, type TableReference } from './column-completion.ts';

const tables: Record<string, string[]> = {
  user: ['id', 'name', 'order date'], orders: ['id', 'user_id', 'total'], users: ['id', 'UserId'], audit_log: ['user', 'current_date'],
};

async function complete(doc: string, { pos = doc.length, dialect = MySQL as SQLDialect, explicit = false } = {}) {
  const refs: TableReference[] = [];
  const source = columnCompletion(dialect, async ref => {
    refs.push(ref);
    return tables[ref.table] ?? [];
  });
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [dialect.extension] });
  const result = await source(new CompletionContext(state, pos, explicit)) as CompletionResult | null;
  return { result, refs, labels: result?.options.map(option => option.label) };
}

test('offers columns of the statement tables where a column is valid', async () => {
  for (const marked of [
    'select * from user where na|',
    'select na| from user',
    'select id, na| from user',
    'select * from user u join orders o on na|',
    'select * from user order by na|',
    'update user set na|',
    'select count(na|) from user',
  ]) {
    const pos = marked.indexOf('|');
    const doc = marked.replace('|', '');
    const { labels, result } = await complete(doc, { pos });
    assert.ok(labels?.includes('name'), doc);
    assert.equal(result?.from, pos - 2, doc);
  }
});

test('does not offer columns where a column is not valid', async () => {
  for (const doc of [
    'select * from user l', 'select * from us', 'select * from user u join orders o', 'select * fr',
    'select * from user limit i', 'insert into user (id) values (n',
  ]) {
    assert.equal((await complete(doc)).result, null, doc);
  }
  assert.equal((await complete('select * from user where ')).result, null);
  assert.ok((await complete('select * from user where ', { explicit: true })).labels?.includes('name'));
});

test('offers columns of the aliased table after a qualifier', async () => {
  const doc = 'select o. from app.user as u left join `orders` o on o.user_id = u.id';
  const pos = 'select o.'.length;
  const { result, refs } = await complete(doc, { pos });
  assert.deepEqual(refs, [{ table: 'orders', schema: undefined }]);
  assert.equal(result?.from, pos);
  assert.deepEqual(result?.options.map(option => option.label), ['id', 'user_id', 'total']);
  const schema = await complete('select * from app.user u where u.n');
  assert.deepEqual(schema.refs, [{ table: 'user', schema: 'app' }]);
  assert.equal((await complete('select * from app.')).result, null);
});

test('offers columns in an INSERT column list', async () => {
  for (const doc of ['insert into user (n', 'insert into user (id, n']) {
    assert.ok((await complete(doc)).labels?.includes('name'), doc);
  }
});

test('merges shared column names and quotes names that need it', async () => {
  const { result } = await complete('select * from user u, orders o where i');
  const id = result?.options.filter(option => option.label === 'id');
  assert.equal(id?.length, 1);
  assert.equal(id?.[0].detail, 'u, o');
  assert.equal(result?.options.find(option => option.label === 'order date')?.apply, '`order date`');
  const pg = await complete('select * from Users where u', { dialect: PostgreSQL });
  assert.deepEqual(pg.refs, [{ table: 'users', schema: undefined }]);
  assert.equal(pg.result?.options.find(option => option.label === 'UserId')?.apply, '"UserId"');
  const quoted = await complete('select * from "Users" where u', { dialect: PostgreSQL });
  assert.deepEqual(quoted.refs, [{ table: 'Users', schema: undefined }]);
  // Bare, PostgreSQL reads these as CURRENT_USER and the current date rather than the columns.
  const values = await complete('delete from audit_log where u', { dialect: PostgreSQL });
  assert.equal(values.result?.options.find(option => option.label === 'user')?.apply, '"user"');
  assert.equal((await complete('delete from audit_log where c', { dialect: PostgreSQL })).result?.options
    .find(option => option.label === 'current_date')?.apply, '"current_date"');
});

async function completeTables(marked: string, { dialect = MySQL as SQLDialect, explicit = false } = {}) {
  const pos = marked.includes('|') ? marked.indexOf('|') : marked.length;
  const doc = marked.replace('|', '');
  const schemas: (string | undefined)[] = [];
  const source = tableCompletion(dialect, async schema => {
    schemas.push(schema);
    return ['orders', 'user', 'Users'];
  });
  const state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [dialect.extension] });
  const result = await source(new CompletionContext(state, pos, explicit)) as CompletionResult | null;
  return { result, schemas, pos };
}

test('offers table names where a table is valid', async () => {
  for (const doc of [
    'select * from us', 'select * from user u join or', 'select * from user u left join or', 'select * from user, or',
    'insert into us', 'update us', 'delete from us', 'truncate table us', 'select * from (select * from us',
    'select * from us| where id = 1',
  ]) {
    const { result, schemas, pos } = await completeTables(doc);
    assert.deepEqual(result?.options.map(option => option.label), ['orders', 'user', 'Users'], doc);
    assert.equal(result?.from, pos - 2, doc);
    assert.deepEqual(schemas, [undefined], doc);
  }
  for (const doc of [
    'select * from user where us', 'select * from user u', 'select * from user u l', 'select extract(year from us',
    'create table us', 'select us', 'select * from ',
  ]) {
    assert.equal((await completeTables(doc)).result, null, doc);
  }
  assert.equal((await completeTables('select * from ', { explicit: true })).result?.options.length, 3);
});

test('offers the tables of a schema after its qualifier', async () => {
  for (const doc of ['select * from app.us', 'select * from `app`.us', 'select * from app.']) {
    const { result, schemas, pos } = await completeTables(doc);
    assert.deepEqual(schemas, ['app'], doc);
    assert.equal(result?.from, doc.endsWith('.') ? pos : pos - 2, doc);
  }
  assert.deepEqual((await completeTables('select * from App.us', { dialect: PostgreSQL })).schemas, ['app']);
});

test('completes inside quoted identifiers', async () => {
  // Unterminated: picking a name also closes the quote.
  const open = await completeTables('select * from `us');
  assert.equal(open.result?.from, open.pos - 2);
  assert.equal(open.result?.options.find(option => option.label === 'user')?.apply, 'user`');
  // Closed by the editor's bracket closing: the name goes between the quotes as is.
  const closed = await completeTables('select * from `us|`');
  assert.equal(closed.result?.from, closed.pos - 2);
  assert.equal(closed.result?.options.find(option => option.label === 'user')?.apply, undefined);
  assert.equal((await completeTables('select * from `|`')).result?.options.length, 3);
  assert.equal((await completeTables('select * from `user`')).result, null);
  assert.equal((await completeTables('select * from `app`.`us|`')).schemas[0], 'app');
  const pg = await completeTables('select * from "Us|"', { dialect: PostgreSQL });
  assert.equal(pg.result?.options.find(option => option.label === 'Users')?.apply, undefined);
  assert.equal(pg.result?.from, pg.pos - 2);

  const column = await complete('select * from user where `order d');
  assert.equal(column.result?.options.find(option => option.label === 'order date')?.apply, 'order date`');
  const qualified = await complete('select u.`na` from user u', { pos: 'select u.`na'.length });
  assert.deepEqual(qualified.refs, [{ table: 'user', schema: undefined }]);
  assert.ok(qualified.labels?.includes('name'));
  const pgColumn = await complete('select * from users where "Us', { dialect: PostgreSQL });
  assert.equal(pgColumn.result?.options.find(option => option.label === 'UserId')?.apply, 'UserId"');
});

test('does not complete names inside strings or comments', async () => {
  for (const doc of ["select * from user where name = 'na", 'select * from user where -- na', 'select * from user /* na']) {
    assert.equal((await complete(doc, { explicit: true })).result, null, doc);
  }
  assert.equal((await completeTables("select * from user where name = 'from us")).result, null);
});
