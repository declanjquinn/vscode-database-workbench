import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandMessage, connectionTarget, credentialTarget, displayName, displaySql, effectiveSsl, endpointTarget, hasPostgresSessionAffinity, matchesQueryBinding, mysqlGridProofRequired,
  requireApprovedTransport, targetLabel } from './operation-target.ts';
import type { ConnConfig } from './drivers.ts';

const profile: ConnConfig = {
  id: 'local', name: 'Warehouse', engine: 'mysql', host: '127.0.0.1', port: 3306,
  user: 'reader', database: 'starting_database', production: true,
};

test('confirmation SQL keeps its layout but shows hidden and text-direction characters', () => {
  assert.equal(displaySql('SELECT 1\r\n\tFROM t'), 'SELECT 1\r\n\tFROM t');
  assert.equal(displaySql('SELECT\r1'), 'SELECT\\u{d}1');
  assert.equal(displaySql('DELETE FROM orders /*‮⁦ WHERE id = 42⁩*/\u0000 '),
    'DELETE FROM orders /*\\u{202e}\\u{2066} WHERE id = 42\\u{2069}*/\\u{0}\\u{2028}');
});

test('a literal Unicode escape remains distinguishable from a hidden character in production prompts', () => {
  for (const display of [displayName, displaySql]) {
    assert.equal(display('tenant\u200b'), 'tenant\\u{200b}');
    assert.equal(display('tenant\\u{200b}'), 'tenant\\u{5c}u{200b}');
    assert.notEqual(display('[tenant](west)'), display('[tenant] (west)'));
    assert.equal(display('literal\\path'), 'literal\\path');
  }
});

test('target labels use the confirmed database and visibly distinguish production profiles', () => {
  assert.equal(targetLabel(profile, 'selected_database'), 'Production · Warehouse · 127.0.0.1:3306 · Database selected_database');
  assert.equal(targetLabel({ ...profile, production: false }, 'selected_database'),
    'Connection · Warehouse · 127.0.0.1:3306 · Database selected_database');
  assert.equal(targetLabel(profile), 'Production · Warehouse · 127.0.0.1:3306 · Database (none)');
});

test('PostgreSQL labels distinguish the login database, selected schema and transaction controls', () => {
  const cfg = { ...profile, engine: 'postgres' as const, host: '::1', port: 5432, database: undefined };
  assert.equal(targetLabel(cfg, 'analytics'), 'Production · Warehouse · [::1]:5432 · Database reader · Schema analytics');
  assert.match(targetLabel({ ...cfg, database: 'inventory' }, undefined, 'transaction'), /Configured database inventory · Current transaction$/);
  assert.match(targetLabel(cfg, 'analytics', 'statement'), /Schema analytics \(session default\)$/);
  assert.equal(targetLabel({ ...cfg, database: 'warehouse_alias' }, 'analytics', 'statement', 'inventory'),
    'Production · Warehouse · [::1]:5432 · Database inventory · Configured database warehouse_alias · Schema analytics (session default)');
  assert.match(targetLabel({ ...cfg, database: 'inventory' }, undefined, 'transaction', 'inventory'), /Database inventory · Current transaction$/);
});

test('query history preserves the server transaction outcome and affected-row count', () => {
  const empty = { rows: [], fields: [], raw: [] };
  assert.equal(commandMessage({ ...empty, command: 'ROLLBACK' }), 'ROLLBACK');
  assert.equal(commandMessage({ ...empty, command: 'COMMIT' }), 'COMMIT');
  assert.equal(commandMessage({ ...empty, affected: 3, changed: 0 }), '3 row(s) matched, 0 changed');
  assert.equal(commandMessage({ ...empty, command: 'UPDATE', affected: 0 }), 'UPDATE · 0 row(s) affected');
});

test('saved remote connections default to verified TLS and keep their legacy query bindings', () => {
  const remote = { ...profile, host: 'db.example' };
  const plaintext = { ...remote, ssl: false };
  assert.equal(effectiveSsl(remote), true);
  assert.equal(effectiveSsl(plaintext), false);
  assert.equal(credentialTarget(remote), credentialTarget({ ...remote, ssl: true }));
  assert.notEqual(credentialTarget(remote), credentialTarget(plaintext));
  assert.equal(matchesQueryBinding(remote, connectionTarget(plaintext)), true);
  assert.equal(matchesQueryBinding({ ...remote, ssl: true }, connectionTarget(plaintext)), false);
  for (const host of ['localhost', '127.0.0.2', '::1', '/var/run/postgresql']) {
    assert.equal(effectiveSsl({ host }), false);
    assert.equal(effectiveSsl({ host, ssl: true }), true);
  }
  // `localhost.` skips the hosts file and is resolved through DNS, so it is not known to be this machine.
  assert.equal(effectiveSsl({ host: 'localhost.' }), true);
  assert.equal(effectiveSsl({ host: '//fileserver/pipe/db' }), true);
});

test('remote MySQL and MariaDB grids require table proof even on an unmarked profile', () => {
  for (const engine of ['mysql', 'mariadb'] as const) {
    assert.ok(mysqlGridProofRequired({ engine, host: 'db.example', production: false }));
    assert.ok(mysqlGridProofRequired({ engine, host: 'localhost', production: true }));
    assert.equal(mysqlGridProofRequired({ engine, host: '127.0.0.1' }), false);
  }
});

test('every endpoint needs a Production choice and remote endpoints require verified TLS', () => {
  const host = 'db.example';
  for (const ssl of [false, true, undefined]) {
    assert.throws(() => requireApprovedTransport({ host, ssl }), /no saved Production setting/i);
  }
  for (const production of [false, true]) {
    assert.throws(() => requireApprovedTransport({ host, ssl: false, production }), /remote connections require verified TLS/i);
    requireApprovedTransport({ host, ssl: true, production });
    requireApprovedTransport({ host, production });
  }
  for (const host of ['localhost', '127.0.0.1', '::1', '/var/run/postgresql']) {
    for (const ssl of [false, true, undefined]) {
      assert.throws(() => requireApprovedTransport({ host, ssl }), /no saved Production setting/i);
    }
    requireApprovedTransport({ host, ssl: false, production: false });
    requireApprovedTransport({ host, ssl: true, production: true });
  }
});

test('PostgreSQL session affinity is an explicit claim bound to the approved endpoint', () => {
  const pg = { ...profile, engine: 'postgres' as const, ssl: true, ca: '/ca.pem', caFingerprint: 'first' };
  assert.equal(hasPostgresSessionAffinity(pg), false);
  const verified = { ...pg, postgresSessionAffinity: endpointTarget(pg) };
  assert.equal(hasPostgresSessionAffinity(verified), true);
  assert.equal(hasPostgresSessionAffinity({ ...verified, name: 'Renamed' }), true);
  for (const change of [{ host: 'other.example' }, { port: 6432 }, { database: 'other' }, { caFingerprint: 'second' }]) {
    assert.equal(hasPostgresSessionAffinity({ ...verified, ...change }), false);
  }
  assert.notEqual(credentialTarget(verified), credentialTarget({ ...verified, caFingerprint: 'second' }));
});
