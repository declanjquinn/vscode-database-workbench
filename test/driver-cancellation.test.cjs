'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

test('a timed-out MySQL stop cannot run a late identity check or kill', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let release;
  let verified = 0;
  let killed = 0;
  let aborted = 0;
  let helperAborted = 0;
  const helper = new Promise(resolve => { release = resolve; });
  const stopping = cancelMySqlQuery(
    () => helper,
    () => true,
    async () => { verified++; },
    async () => { killed++; },
    () => { aborted++; },
    5,
  );
  assert.equal(await stopping, 'disconnected');
  release({ abort() { helperAborted++; }, async close() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ verified, killed, aborted, helperAborted }, { verified: 0, killed: 0, aborted: 1, helperAborted: 1 });
});

test('a completed MySQL operation cannot be killed by a helper that arrives later', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let release;
  let active = true;
  let verified = 0;
  let killed = 0;
  let aborted = 0;
  const helper = new Promise(resolve => { release = resolve; });
  const stopping = cancelMySqlQuery(
    () => helper,
    () => active,
    async () => { verified++; },
    async () => { killed++; },
    () => { aborted++; },
  );
  active = false;
  release({ abort() {}, async close() {} });
  assert.equal(await stopping, undefined);
  assert.deepEqual({ verified, killed, aborted }, { verified: 0, killed: 0, aborted: 0 });
});

test('a MySQL stop rechecks the victim after identity verification', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let active = true;
  let killed = 0;
  const stopping = cancelMySqlQuery(
    async () => ({ abort() {}, async close() {} }),
    () => active,
    async () => { active = false; },
    async () => { killed++; },
    () => { throw new Error('must not abort a completed operation'); },
  );
  assert.equal(await stopping, undefined);
  assert.equal(killed, 0);
});

test('a stalled MySQL bootstrap check rejects when its deadline expires', async () => {
  const { mysqlBootstrapQuery } = await import('../src/drivers.ts');
  await assert.rejects(
    mysqlBootstrapQuery(() => new Promise(() => {}), 5),
    /bootstrap timed out/i,
  );
});

test('non-ASCII SQL requires all MySQL session text encodings to be utf8mb4', async () => {
  const { mysqlSessionUsesUtf8 } = await import('../src/drivers.ts');
  assert.equal(mysqlSessionUsesUtf8([
    ['character_set_client', 'utf8mb4'],
    ['character_set_connection', 'utf8mb4'],
    ['character_set_results', 'utf8mb4'],
  ]), true);
  assert.equal(mysqlSessionUsesUtf8([
    ['character_set_client', 'utf8mb3'],
    ['character_set_connection', 'utf8mb4'],
    ['character_set_results', 'utf8mb4'],
  ]), false);
  assert.equal(mysqlSessionUsesUtf8([['character_set_client', 'utf8mb4']]), false);
});
