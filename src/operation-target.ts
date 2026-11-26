import type { ConnConfig, Result } from './drivers.ts';
import { isIP } from 'node:net';

// A doubled leading separator can designate a remote UNC resource on Windows.
export const localEndpoint = (host: string) => /^\/(?![\\/])/.test(host) || /^localhost$/i.test(host) ||
  host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

export const mysqlGridProofRequired = (cfg: Pick<ConnConfig, 'engine' | 'host' | 'production'>) =>
  cfg.engine !== 'postgres' && (!!cfg.production || !localEndpoint(cfg.host));

export const effectiveSsl = ({ host, ssl }: Pick<ConnConfig, 'host' | 'ssl'>) =>
  typeof ssl === 'boolean' ? ssl : !localEndpoint(host);

export function requireApprovedTransport(cfg: Pick<ConnConfig, 'host' | 'ssl' | 'production'>) {
  const local = localEndpoint(cfg.host);
  if (typeof cfg.production !== 'boolean') {
    throw new Error('This connection has no saved Production setting. Open Edit Connection and save your Production choice before connecting.');
  }
  if (effectiveSsl(cfg)) return;
  // A profile marked non-production can still point at a production server, and plaintext exposes the password either way.
  if (!local) {
    throw new Error('Remote connections require verified TLS. Open Edit Connection and enable Use SSL, or reach the server through an SSH tunnel on this machine.');
  }
  if (cfg.production && cfg.ssl !== false) {
    throw new Error('This production connection has no saved SSL choice for its local endpoint. Open Edit Connection and explicitly choose Use SSL before connecting.');
  }
}

export const credentialTarget = (cfg: ConnConfig) =>
  JSON.stringify([cfg.engine, cfg.host, cfg.port, cfg.user, effectiveSsl(cfg), cfg.ca,
    ...(cfg.caFingerprint ? [cfg.caFingerprint] : [])]);

export const endpointTarget = (cfg: ConnConfig) => JSON.stringify([credentialTarget(cfg), cfg.database]);
export const hasPostgresSessionAffinity = (cfg: ConnConfig) =>
  cfg.engine === 'postgres' && cfg.postgresSessionAffinity === endpointTarget(cfg);
export const postgresAffinityRequired = (cfg: ConnConfig) =>
  cfg.engine === 'postgres' && !!cfg.production && !hasPostgresSessionAffinity(cfg);
export function requireBoundPostgresSchema(cfg: ConnConfig) {
  if (postgresAffinityRequired(cfg)) {
    throw new Error('This production PostgreSQL endpoint may switch backends. To set a default schema or open a bound query, verify the endpoint session mode in Edit Connection. To use a transaction pool, run BEGIN and SET LOCAL search_path in an unbound SQL editor.');
  }
}

/** Saved settings that identify a SQL target, irrespective of its display name or Production flag. */
export const connectionTarget = (cfg: ConnConfig) => hasPostgresSessionAffinity(cfg)
  ? JSON.stringify([credentialTarget(cfg), cfg.database, true]) : endpointTarget(cfg);
export const sameTarget = (a: ConnConfig, b: ConnConfig) => connectionTarget(a) === connectionTarget(b);
export const sameRetainedTarget = (a: ConnConfig, b: ConnConfig) =>
  sameTarget(a, b) && a.targetRevision === b.targetRevision && a.passwordKey === b.passwordKey;
export const matchesQueryBinding = (cfg: ConnConfig, fingerprint: string) =>
  connectionTarget(cfg) === fingerprint ||
  (cfg.ssl === undefined && effectiveSsl(cfg) && connectionTarget({ ...cfg, ssl: false }) === fingerprint);

const escapeHidden = (c: string) => '\\u{' + c.codePointAt(0)!.toString(16) + '}';
// Keep a connection or database name on one line in a confirmation. Default-ignorable characters (variation selectors,
// the combining grapheme joiner, Hangul fillers), spaces other than U+0020 and the braille blank draw nothing or look like
// a plain space, so a lookalike name would read the same. Escape a literal \u{ prefix to keep the encoding unambiguous.
export const displayName = (name: string) => name.replace(/\\(?=u\{)|\](?=\()|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, escapeHidden);
// SQL keeps its tabs, line breaks and spaces, but hidden and text-direction characters cannot reorder what a confirmation shows.
export const displaySql = (sql: string) => sql.replace(/\\(?=u\{)|\](?=\()|\r(?!\n)|(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, escapeHidden);
// Status bar and quick-pick text draw $(name) as an icon, which is blank for an unknown name.
export const displayLabel = (name: string) => displayName(name).replaceAll('$(', '\\$(');

export function targetLabel(cfg: ConnConfig, schema?: string, context: 'result' | 'statement' | 'transaction' | 'session' | 'database' = 'result', database?: string): string {
  const host = cfg.host.includes(':') && !cfg.host.startsWith('/') ? `[${displayName(cfg.host)}]` : displayName(cfg.host);
  const parts = [cfg.production ? 'Production' : 'Connection', displayName(cfg.name), `${host}:${cfg.port}`];
  if (cfg.engine === 'postgres') {
    const configured = cfg.database || cfg.user;
    parts.push(`${!database && (context === 'transaction' || context === 'statement' || context === 'session') ? 'Configured database' : 'Database'} ${displayName(database ?? configured)}`);
    if (database && database !== configured) parts.push(`Configured database ${displayName(configured)}`);
    if (context === 'session') parts.push('Current SQL session');
    else if (context !== 'database') parts.push(context === 'transaction' ? 'Current transaction' : `Schema ${schema ? displayName(schema) : '(none)'}`);
  } else {
    parts.push(context === 'transaction' ? 'Current transaction' : `Database ${schema ? displayName(schema) : '(none)'}`);
  }
  return parts.join(' · ') + (context === 'statement' ? ' (session default)' : '');
}

export function commandMessage(result: Result): string {
  if (result.affected === undefined) return result.command || 'OK';
  const rows = result.changed === undefined ? 'affected' : `matched, ${result.changed} changed`;
  return `${result.command ? result.command + ' · ' : ''}${result.affected} row(s) ${rows}`;
}
