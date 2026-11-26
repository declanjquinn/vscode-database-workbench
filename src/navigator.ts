import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { open, schemas, tables, columns } from './drivers.ts';
import type { ConnConfig, Driver, Column, ObjectDetail, TableObjectKind } from './drivers.ts';
import { triggerSqlPreview } from './sql.ts';
import { credentialTarget, displayLabel, displayName, effectiveSsl, endpointTarget, hasPostgresSessionAffinity, postgresAffinityRequired, requireBoundPostgresSchema,
  requireApprovedTransport, sameRetainedTarget, sameTarget } from './operation-target.ts';
import { ProfileStore, profileConflict } from './profile-store.ts';
import { readCa } from './private-ca.ts';

// VS Code turns [label](command:…) in notification text into a link that runs the command, so server text must not form one.
// A server error can run to megabytes. Keep its start and its end, where callers append what to do next.
const clipError = (text: string) => text.length > 4_000 ? `${text.slice(0, 3_000)} … ${text.slice(-1_000)}` : text;
export const errText = (e: unknown) => (e instanceof Error ? clipError(e.message) : String(e)).replaceAll('](', '] (');
const displayTreeLabel = (name: string) => errText(displayLabel(name));
// appendCodeblock lets an indented ``` line in database-supplied code close the block, so fence past every backtick run.
const codeTooltip = (code: string) => {
  let length = 3;
  for (const [run] of code.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1);
  const fence = '`'.repeat(length);
  return new vscode.MarkdownString(`${fence}sql\n${code}\n${fence}`);
};

type Session = { cfg: ConnConfig; driver: Promise<Driver>; connected: boolean };
export type QueryScope = {
  cfg: ConnConfig; schema: string | undefined; document: vscode.TextDocument;
  /** The observed search path can change temporarily without changing the saved reconnect target. */
  sessionSchema?: { name: string | undefined };
};
type Reachability = 'reachable' | 'failed';
class ProfileTargetChangedError extends Error {}

function waitForSession<T>(promise: Promise<T>, signal?: AbortSignal, onStop?: () => void): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => {
      reject(signal.reason);
      onStop?.();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void promise.then(value => {
      signal.removeEventListener('abort', stop);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
  });
}

/** Saved connections, their passwords (SecretStorage) and their open sessions. */
// VS Code's experimental system certificates add every OS root to a TLS connection that passes no `ca` of its own.
// mysql2 passes the private CA only inside its secure context, so the approved CA would stop being the only trust.
function requirePinnedMySqlCa(cfg: ConnConfig) {
  const http = vscode.workspace.getConfiguration('http');
  if (cfg.engine !== 'postgres' && cfg.ca && http.get('experimental.systemCertificatesV2') && http.get('systemCertificates')) {
    throw new Error('A MySQL or MariaDB connection cannot keep its private CA certificate as the only trusted issuer while the VS Code setting http.experimental.systemCertificatesV2 is on. Turn that setting off to connect.');
  }
}

export class Connections {
  private ctx: vscode.ExtensionContext;
  private sessions = new Map<string, Session>();
  private querySessions = new Map<QueryScope, Promise<Driver>>();
  private openSessions = new WeakMap<Driver, Promise<Driver>>();
  private metadataSessions = new Map<string, { cfg: ConnConfig; driver: Promise<Driver> }>();
  private reachability = new Map<string, Reachability>();
  private disconnected = new Set<string>();
  /** Connection ids and query tabs whose SQL session dropped after it was open. */
  private lost = new Set<string | QueryScope>();
  private uncertain = new Map<string, string>();
  private running = new WeakMap<Driver, Promise<void>>();
  private closing = new Map<Promise<Driver>, { key: string | QueryScope; done: Promise<void> }>();
  private changing?: string;
  private changed = new vscode.EventEmitter<void>();
  private profiles: ProfileStore;
  private browserActiveId?: string;
  private profilePoll: ReturnType<typeof setInterval>;
  private disposing?: Promise<void>;
  readonly onChange = this.changed.event;
  /** Current default schema per connection id. */
  readonly defaults = new Map<string, string | undefined>();
  /** Per connection, bumped whenever its session ends, so the tree shows it collapsed instead of reconnecting. */
  readonly epochs = new Map<string, number>();
  constructor(ctx: vscode.ExtensionContext) {
    this.ctx = ctx;
    this.profiles = new ProfileStore(ctx.globalStorageUri.fsPath);
    this.profilePoll = setInterval(() => this.reconcileProfiles(), 1_000).unref();
  }

  private legacyProfiles() {
    return this.ctx.globalState.get<ConnConfig[]>('connections', []);
  }

  list(): ConnConfig[] {
    return this.profiles.list(this.legacyProfiles());
  }

  disconnectableProfiles() {
    const profiles = new Map<string, ConnConfig>();
    try { for (const cfg of this.list()) profiles.set(cfg.id, cfg); }
    catch { /* Closing a connection does not require its saved record. */ }
    for (const { cfg } of [...this.sessions.values(), ...this.metadataSessions.values(), ...this.querySessions.keys()]) {
      if (!profiles.has(cfg.id)) profiles.set(cfg.id, cfg);
    }
    return [...profiles.values()];
  }

  currentProfile(cfg: ConnConfig) {
    return this.checkConfig(cfg);
  }
  // Desktop reuses the window for a workspace. Browser tabs sharing that workspace need separate selections.
  get activeId() {
    return vscode.env.uiKind === vscode.UIKind.Web ? this.browserActiveId : this.ctx.workspaceState?.get<string>('active');
  }
  get active(): ConnConfig | undefined {
    const id = this.activeId;
    return this.list().find(c => c.id === id);
  }
  async setActive(cfg: ConnConfig) {
    if (vscode.env.uiKind === vscode.UIKind.Web) this.browserActiveId = cfg.id;
    else await this.ctx.workspaceState.update('active', cfg.id);
    this.changed.fire();
  }
  state(id: string) {
    const session = this.sessions.get(id);
    if (session) return session.connected ? 'connected' : 'connecting';
    return this.reachability.get(id) ?? 'disconnected';
  }

  isDisconnected(id: string) { return this.disconnected.has(id); }
  reconnect(id: string) {
    const reconnecting = this.disconnected.delete(id);
    if (reconnecting) this.changed.fire();
    return reconnecting;
  }
  hasSqlSessions(id: string) {
    return this.sessions.has(id) || [...this.querySessions.keys()].some(scope => scope.cfg.id === id);
  }
  hasQuerySession(scope: QueryScope) {
    return this.querySessions.has(scope) || this.lost.has(scope);
  }
  hasLostSession(key: string | QueryScope) {
    return this.lost.has(key);
  }

  /** Throws once after a SQL session dropped. The server rolled back any open transaction, so the next
   * statement must not quietly autocommit on a fresh connection as if that transaction were still open. */
  checkLost(key: string | QueryScope) {
    const id = typeof key === 'string' ? key : key.cfg.id;
    const lost = this.lost.delete(key);
    const unknown = this.uncertain.get(id);
    if (unknown) {
      this.uncertain.delete(id);
      throw new Error(unknown);
    }
    if (lost) throw new Error('The connection was lost. Its transaction and session settings cannot carry over to a new session. Check what was committed and which schema is selected, then run again.');
  }

  /** A shared session that ran statements before this activation ended with the old extension host. */
  markLost(id: string) { this.lost.add(id); }

  recordUnknownOutcome(cfg: ConnConfig, message: string) {
    this.uncertain.set(cfg.id, message);
  }

  profileForEdit(cfg: ConnConfig) {
    if (this.disposing) throw new Error('SQL Workbench is shutting down.');
    if (this.changing === cfg.id) throw new Error(`Connection "${cfg.name}" is being updated. Try again once it is saved.`);
    const saved = this.profiles.read(cfg.id, this.legacyProfiles().find(c => c.id === cfg.id)).cfg;
    if (!saved || !sameRetainedTarget(saved, cfg)) {
      throw new ProfileTargetChangedError(`Connection "${cfg.name}" has changed. Refresh Schemas or run the query again.`);
    }
    return saved;
  }

  private checkConfig(cfg: ConnConfig) {
    const saved = this.profileForEdit(cfg);
    requireApprovedTransport(saved);
    return saved;
  }

  /** The long-lived session for a connection, opened on demand. */
  async driver(cfg: ConnConfig, signal?: AbortSignal): Promise<Driver> {
    signal?.throwIfAborted();
    this.checkConfig(cfg);
    if (this.isDisconnected(cfg.id)) throw new Error('Expand the connection in Schemas to reconnect.');
    let session = this.sessions.get(cfg.id);
    // Another window can edit the saved connection, and only that window closes its sessions.
    if (session && !sameRetainedTarget(session.cfg, cfg)) {
      const wasConnected = session.connected;
      this.drop(cfg.id, session);
      void this.retire(cfg.id, session.driver).catch(() => {});
      if (wasConnected) {
        this.lost.add(cfg.id);
        throw new Error('The connection session was replaced. Run the statement again.');
      }
      session = undefined;
    }
    if (!session) {
      let schema: string | undefined;
      const lost = () => this.drop(cfg.id, mine, true);
      const driver = this.openSession(cfg, lost, signal, async d => {
        if (!postgresAffinityRequired(this.checkConfig(cfg))) schema = await d.currentSchema().catch(() => undefined);
      });
      const mine: Session = { cfg, driver, connected: false };
      this.sessions.set(cfg.id, mine);
      mine.driver.then(d => {
        if (this.sessions.get(cfg.id) !== mine) return;
        this.openSessions.set(d, mine.driver);
        mine.connected = true;
        this.reachability.set(cfg.id, 'reachable');
        if (schema !== undefined) this.defaults.set(cfg.id, schema);
        this.changed.fire();
      }, lost);
      this.changed.fire();
      return mine.driver;
    }
    return waitForSession(session.driver, signal);
  }

  async queryDriver(scope: QueryScope, finishTransaction = false, signal?: AbortSignal,
    transactionStatus = (driver: Driver) => driver.transactionStatus()): Promise<Driver> {
    signal?.throwIfAborted();
    const { cfg, schema } = scope;
    const existing = this.querySessions.get(scope);
    if (scope.document.isClosed) throw new Error('The query tab is closed. Run the query again from an open tab.');
    let current: ConnConfig;
    try {
      current = this.checkConfig(cfg);
    } catch (e) {
      // A different window may have replaced the saved target while this tab still owns its old session.
      // Retire it before reporting the mismatch, so a later retry cannot run on that stale transaction.
      if (existing && e instanceof ProfileTargetChangedError) {
        this.lost.add(scope);
        void this.closeQuery(scope, true).catch(() => {});
      }
      throw e;
    }
    if (existing) {
      if (postgresAffinityRequired(current)) {
        if (!finishTransaction) requireBoundPostgresSchema(current);
        const retained = await waitForSession(existing, signal);
        await this.assertCurrentSession(cfg, retained, scope);
        if (await transactionStatus(retained) === 'idle') requireBoundPostgresSchema(current);
      }
      return waitForSession(existing, signal);
    }
    if (this.isDisconnected(cfg.id)) throw new Error('Expand the connection in Schemas to reconnect.');
    requireBoundPostgresSchema(current);
    if (!schema) throw new Error(`Choose a schema for the query tab before running it.`);

    let ready = false;
    const forget = () => {
      if (this.querySessions.get(scope) !== session) return;
      this.querySessions.delete(scope);
      if (ready) {
        this.lost.add(scope);
        scope.sessionSchema = undefined;
        this.changed.fire();
      }
    };
    const session = this.openSession(cfg, forget, signal, async d => {
      requireBoundPostgresSchema(this.checkConfig(cfg));
      await d.setSchema(schema);
    });
    this.querySessions.set(scope, session);
    void session.then(d => {
      this.openSessions.set(d, session);
      ready = true;
    }, forget);
    return session;
  }

  isCurrentSession(cfg: ConnConfig, driver: Driver, scope?: QueryScope): boolean {
    try { this.checkConfig(cfg); } catch { return false; }
    if (scope && (scope.document.isClosed || scope.cfg.id !== cfg.id || !sameRetainedTarget(scope.cfg, cfg))) return false;
    const retained = scope ? this.querySessions.get(scope) : this.sessions.get(cfg.id)?.driver;
    return !!retained && this.openSessions.get(driver) === retained;
  }

  /** Confirm that a driver is still the retained session selected before dispatch. Never reconnects. */
  assertCurrentSession(cfg: ConnConfig, driver: Driver, scope?: QueryScope): Promise<void> {
    return this.withCurrentSession(cfg, driver, scope, () => {});
  }

  private async withCurrentSession<T>(cfg: ConnConfig, driver: Driver, scope: QueryScope | undefined, action: () => T): Promise<Awaited<T>> {
    this.checkConfig(cfg);
    if (scope) {
      if (scope.document.isClosed) throw new Error(`The query tab is closed. Run the query again from an open tab.`);
      if (scope.cfg.id !== cfg.id || !sameRetainedTarget(scope.cfg, cfg)) {
        throw new Error(`The query tab's connection has changed. Run it again after selecting the saved connection.`);
      }
      const promise = this.querySessions.get(scope);
      if (!promise) throw new Error(`The query tab's connection session is no longer available. Run the query again.`);
      const current = await promise.catch(() => undefined);
      if (this.querySessions.get(scope) !== promise || current !== driver) {
        throw new Error(`The query tab's connection session was replaced. Run the query again.`);
      }
      if (scope.document.isClosed) throw new Error(`The query tab is closed. Run the query again from an open tab.`);
    } else {
      const session = this.sessions.get(cfg.id);
      if (!session || !sameRetainedTarget(session.cfg, cfg)) {
        throw new Error(`The connection session was replaced. Run the query again.`);
      }
      const current = await session.driver.catch(() => undefined);
      if (this.sessions.get(cfg.id) !== session || current !== driver) {
        throw new Error(`The connection session was replaced. Run the query again.`);
      }
    }
    this.checkConfig(cfg);
    return await action();
  }

  /** Keep a dispatched statement or grid transaction on its session until its response is known. */
  runInSession<T>(cfg: ConnConfig, driver: Driver, scope: QueryScope | undefined, action: () => Promise<T>): Promise<Awaited<T>> {
    return this.withCurrentSession(cfg, driver, scope, async () => {
      if (this.running.has(driver)) throw new Error('The SQL session is already executing.');
      let finished!: () => void;
      this.running.set(driver, new Promise<void>(resolve => { finished = resolve; }));
      try { return await action(); }
      finally {
        this.running.delete(driver);
        finished();
      }
    });
  }

  private retire(key: string | QueryScope, session: Promise<Driver>) {
    const existing = this.closing.get(session);
    if (existing) return existing.done;
    const done = session.then(async d => {
      await this.running.get(d);
      await d.close();
    }, () => {}).finally(() => { this.closing.delete(session); });
    this.closing.set(session, { key, done });
    return done;
  }

  /** The extension's own session for schema browsing, completion and edit targets, so nothing it runs lands in a
   * SQL session: an aborted transaction, cleared warnings, or a lock held until the user's COMMIT. */
  async metadata(cfg: ConnConfig, signal?: AbortSignal): Promise<Driver> {
    signal?.throwIfAborted();
    this.checkConfig(cfg);
    if (this.isDisconnected(cfg.id)) throw new Error('Expand the connection in Schemas to reconnect.');
    const existing = this.metadataSessions.get(cfg.id);
    if (existing && sameRetainedTarget(existing.cfg, cfg)) return waitForSession(existing.driver, signal);
    if (existing) void existing.driver.then(d => d.close(), () => {});
    const forget = () => { if (this.metadataSessions.get(cfg.id) === mine) this.metadataSessions.delete(cfg.id); };
    const mine = {
      cfg,
      driver: this.openSession(cfg, forget, signal, async d => {
        // A transaction pool could return a backend with altered settings to an unrelated client.
        const current = this.checkConfig(cfg);
        if (current.engine !== 'postgres' || hasPostgresSessionAffinity(current)) await d.query(d.setup);
      }),
    };
    this.metadataSessions.set(cfg.id, mine);
    void mine.driver.catch(forget);
    return mine.driver;
  }

  async closeQuery(scope: QueryScope, preserveLoss = false) {
    const session = this.querySessions.get(scope);
    this.querySessions.delete(scope);
    scope.sessionSchema = undefined;
    if (!preserveLoss) this.lost.delete(scope);
    if (session) await this.retire(scope, session);
    else await [...this.closing.values()].find(close => close.key === scope)?.done;
  }

  /** A separate connection, e.g. for applying grid edits in their own transaction. */
  fresh(cfg: ConnConfig, onLost?: () => void, signal?: AbortSignal): Promise<Driver> {
    return this.openSession(cfg, onLost, signal);
  }

  private openSession(cfg: ConnConfig, onLost?: () => void, signal?: AbortSignal, prepare?: (driver: Driver) => Promise<void>) {
    const timeout = AbortSignal.timeout(30_000);
    const setup = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let driver: Driver | undefined;
    const abort = () => {
      const d = driver;
      driver = undefined;
      d?.abort();
    };
    const opening = (async () => {
      setup.throwIfAborted();
      requirePinnedMySqlCa(cfg);
      const saved = this.checkConfig(cfg);
      const { password } = await this.savedCredential(saved);
      setup.throwIfAborted();
      const current = this.checkConfig(saved);
      requirePinnedMySqlCa(current);
      const d = driver = await open(current, requireSavedPassword(password), onLost);
      try {
        setup.throwIfAborted();
        if (prepare) await prepare(d);
        setup.throwIfAborted();
        return d;
      } catch (error) {
        if (setup.aborted) abort();
        else await d.close();
        throw error;
      }
    })();
    return waitForSession(opening, setup, abort);
  }
  private async savedCredential(cfg?: ConnConfig): Promise<{ stored?: string; password: string | null }> {
    if (!cfg) return { password: '' };
    const stored = cfg.passwordKey ? await this.ctx.secrets.get(secretKey(cfg)) : undefined;
    if (stored !== undefined) {
      try {
        const record = JSON.parse(stored);
        if (record?.id === cfg.id && record.target === credentialTarget(cfg) && typeof record.password === 'string') {
          return { stored, password: record.password };
        }
      } catch { /* A malformed secret cannot authorize a login. */ }
      return { stored, password: null };
    }
    const legacy = await this.ctx.secrets.get(legacySecretKey(cfg));
    // Legacy profiles with no stored secret historically connected with an empty password.
    return { stored: legacy, password: !cfg.passwordKey && legacy === undefined ? '' : null };
  }

  private assertDraft(id: string, old?: ConnConfig) {
    const { cfg: saved, revision } = this.profiles.read(id, this.legacyProfiles().find(c => c.id === id));
    if (!saved && !old && !revision) return;
    if (!saved || !old || saved.profileRevision !== old.profileRevision || !sameRetainedTarget(saved, old) ||
      saved.name !== old.name || saved.production !== old.production) {
      throw profileConflict();
    }
    return saved;
  }
  /** Test draft settings and return the saved password observed alongside the test. `warn` receives problems that
   * do not block saving, such as a MySQL production login that cannot verify its sessions. */
  async test(cfg: ConnConfig, password?: string, old = this.list().find(c => c.id === cfg.id),
    warn?: (detail: string) => void): Promise<string | null> {
    if (this.changing === cfg.id) throw new Error('The connection is being updated. Try again once it is saved.');
    const savedCfg = this.assertDraft(cfg.id, old);
    requireApprovedTransport(cfg);
    requirePasswordForTarget(cfg, password, savedCfg);
    const { password: saved } = await this.savedCredential(savedCfg);
    this.assertDraft(cfg.id, old);
    if (this.changing === cfg.id) throw new Error('The connection is being updated. Try again once it is saved.');
    requirePinnedMySqlCa(cfg);
    const secret = password ?? requireSavedPassword(saved);
    const driver = await open(cfg, secret);
    try {
      // Production confirmations and Stop identify the SQL session from a second session; check that path now.
      if (cfg.production && warn && driver.schemaForConfirmation) {
        try {
          const metadata = await open(cfg, secret);
          try { await driver.schemaForConfirmation(metadata); }
          finally { await metadata.close(); }
        } catch (e) { warn(errText(e instanceof Error && e.cause ? e.cause : e)); }
      }
    } finally { await driver.close(); }
    this.assertDraft(cfg.id, old);
    return saved;
  }
  private drop(id: string, session: Session, failed = false) {
    if (this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    this.defaults.delete(id);
    if (failed) this.reachability.set(id, 'failed');
    if (failed && session.connected) this.lost.add(id);
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    this.changed.fire();
  }
  /** Publish a schema observed on a retained session without issuing another query. */
  recordSchema(cfg: ConnConfig, schema: string | undefined): void {
    if (this.defaults.get(cfg.id) === schema) return;
    this.defaults.set(cfg.id, schema);
    this.changed.fire();
  }
  /** Re-read the default schema (the user may have run USE / SET search_path). */
  async syncSchema(cfg: ConnConfig) {
    const session = this.sessions.get(cfg.id);
    if (!session) return;
    const d = await session.driver.catch(() => undefined);
    if (!d) return;
    let profile: ConnConfig;
    try { profile = this.checkConfig(session.cfg); }
    catch { return; }
    const s = postgresAffinityRequired(profile) ? undefined : await d.currentSchema().catch(() => undefined);
    if (this.sessions.get(cfg.id) !== session) return;
    this.recordSchema(cfg, s);
  }
  async disconnect(id: string, preserveLoss = false) {
    if (!preserveLoss) this.lost.delete(id);
    const session = this.sessions.get(id);
    if (preserveLoss && session?.connected) this.lost.add(id);
    if (session) this.drop(id, session);
    const closing = session && this.retire(id, session.driver);
    const queries = [...this.querySessions.keys()].filter(scope => scope.cfg.id === id);
    if (preserveLoss) for (const scope of queries) this.lost.add(scope);
    const metadata = this.metadataSessions.get(id);
    this.metadataSessions.delete(id);
    await Promise.all([
      closing,
      metadata?.driver.then(d => d.close(), () => {}),
      ...queries.map(scope => this.closeQuery(scope, preserveLoss)),
      ...[...this.closing.values()].filter(({ key }) => (typeof key === 'string' ? key : key.cfg.id) === id).map(close => close.done),
    ]);
  }
  async disconnectExplicitly(id: string) {
    this.disconnected.add(id);
    this.reachability.delete(id);
    if (!this.sessions.has(id)) this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    const closed = this.disconnect(id, true);
    this.changed.fire();
    await closed;
  }
  async save(cfg: ConnConfig, password?: string, old?: ConnConfig, testedSavedPassword?: string | null, confirmClose?: () => Promise<boolean>) {
    this.assertDraft(cfg.id, old);
    requireApprovedTransport(cfg);
    requirePasswordForTarget(cfg, password, old);
    if (old) {
      const replace = !sameTarget(old, cfg) || (password !== undefined && (!old.passwordKey || password !== testedSavedPassword));
      if (replace && confirmClose && !(await confirmClose())) return false;
    }
    await this.change(cfg.id, old, cfg, password, testedSavedPassword);
    return true;
  }
  async remove(cfg: ConnConfig) {
    await this.change(cfg.id, cfg);
  }

  private async change(id: string, old?: ConnConfig, cfg?: ConnConfig, password?: string, testedSavedPassword?: string | null) {
    if (this.changing !== undefined) throw new Error('A connection update is already in progress. Try again once it finishes.');
    this.changing = id;
    let stagedKey: string | undefined;
    try {
      const saved = this.assertDraft(id, old);
      const credential = cfg && await this.savedCredential(saved);
      const savedPassword = credential?.password;
      this.assertDraft(id, old);
      if (testedSavedPassword !== undefined && savedPassword !== testedSavedPassword) {
        throw new Error('The saved password changed during the connection test. Open Edit Connection to try again.');
      }
      if (cfg && password === undefined && savedPassword === null) requireSavedPassword(savedPassword);
      const credentialsChanged = cfg && (!saved || credentialTarget(saved) !== credentialTarget(cfg) ||
        (password !== undefined && (!saved.passwordKey || password !== savedPassword)));
      const replacement = !cfg || !saved || !sameTarget(saved, cfg) || credentialsChanged;
      const revision = (saved?.profileRevision ?? 0) + 1;
      const next = cfg && {
        ...cfg, profileRevision: revision, targetRevision: replacement ? revision : saved?.targetRevision,
        postgresSessionAffinity: hasPostgresSessionAffinity(cfg) ? cfg.postgresSessionAffinity : undefined,
        passwordKey: credentialsChanged ? randomUUID() : saved?.passwordKey,
      };
      if (credentialsChanged) {
        // Publish a new credential under its own key before exposing the settings that use it.
        stagedKey = secretKey(next!);
        await this.ctx.secrets.store(stagedKey, JSON.stringify({ id, target: credentialTarget(cfg), password: password ?? '' }));
        this.assertDraft(id, old);
      }
      if (replacement) await this.disconnect(id, true);
      if (cfg && (await this.savedCredential(saved)).stored !== credential?.stored) {
        throw new Error('The saved password changed during the connection update. Open Edit Connection to try again.');
      }
      this.assertDraft(id, old);
      this.profiles.publish(id, revision, next);
      stagedKey = undefined;
      if (replacement) this.reachability.delete(id);
      else if (next) this.updateConfigRefs(id, next);
      if (saved && (!next || credentialsChanged)) {
        const keys = saved.passwordKey ? [secretKey(saved), legacySecretKey(saved)] : [legacySecretKey(saved)];
        await Promise.all(keys.map(key => this.ctx.secrets.delete(key))).then(undefined, () => {
          void vscode.window.showWarningMessage('The connection was saved, but the previous password could not be removed from Secret Storage.');
        });
      }
    } catch (e) {
      if (stagedKey) await this.ctx.secrets.delete(stagedKey).then(undefined, () => {});
      throw e;
    } finally {
      this.changing = undefined;
      this.changed.fire();
    }
  }

  /** Keep retained sessions' display/config references current for non-target edits. */
  private updateConfigRefs(id: string, cfg: ConnConfig) {
    if (postgresAffinityRequired(cfg)) this.defaults.delete(id);
    const session = this.sessions.get(id);
    if (session && sameRetainedTarget(session.cfg, cfg)) session.cfg = cfg;
    const metadata = this.metadataSessions.get(id);
    if (metadata && sameRetainedTarget(metadata.cfg, cfg)) metadata.cfg = cfg;
    for (const scope of this.querySessions.keys()) {
      if (scope.cfg.id === id && sameRetainedTarget(scope.cfg, cfg)) scope.cfg = cfg;
    }
  }

  private sessionIds() {
    return new Set([...this.sessions.keys(), ...this.metadataSessions.keys(), ...[...this.querySessions.keys()].map(scope => scope.cfg.id)]);
  }

  private reconcileProfiles() {
    const ids = this.sessionIds();
    if (!ids.size) return;
    const legacy = this.legacyProfiles();
    let changed = false;
    for (const id of ids) {
      if (this.changing === id) continue;
      let saved: ConnConfig | undefined;
      try { saved = this.profiles.read(id, legacy.find(cfg => cfg.id === id)).cfg; }
      catch { continue; } // Dispatch checks the current record again. Only a verified change can retire the session.
      const stale = (cfg: ConnConfig) => !saved || !sameRetainedTarget(saved, cfg);
      const session = this.sessions.get(id);
      const metadata = this.metadataSessions.get(id);
      const queries = [...this.querySessions.keys()].filter(scope => scope.cfg.id === id);
      if (session && stale(session.cfg)) {
        if (session.connected) this.lost.add(id);
        this.reachability.delete(id);
        this.drop(id, session);
        void this.retire(id, session.driver).catch(() => {});
      }
      if (metadata && stale(metadata.cfg)) {
        this.metadataSessions.delete(id);
        void this.retire(id, metadata.driver).catch(() => {});
        changed = true;
      }
      for (const scope of queries) {
        if (!stale(scope.cfg)) continue;
        this.lost.add(scope);
        void this.closeQuery(scope, true).catch(() => {});
        changed = true;
      }
      if (saved && [session?.cfg, metadata?.cfg, ...queries.map(scope => scope.cfg)].some(cfg =>
        cfg && !stale(cfg) && (cfg.profileRevision !== saved.profileRevision || cfg.name !== saved.name || cfg.production !== saved.production))) {
        this.updateConfigRefs(id, saved);
        changed = true;
      }
    }
    if (changed) this.changed.fire();
  }

  dispose() {
    if (this.disposing) return this.disposing;
    clearInterval(this.profilePoll);
    this.changed.dispose();
    const retiring = [...this.closing.values()].map(close => close.done);
    return this.disposing = Promise.allSettled([...retiring, ...[...this.sessionIds()].map(id => this.disconnect(id))]).then(() => {});
  }
}
const secretKey = (cfg: ConnConfig) => `dbClient.credential.${encodeURIComponent(cfg.id)}.${encodeURIComponent(cfg.passwordKey!)}`;
const legacySecretKey = (cfg: ConnConfig) => `dbClient.password.${cfg.id}${cfg.passwordKey ? '.' + cfg.passwordKey : ''}`;

function requireSavedPassword(password: string | null) {
  if (password === null) throw new Error('The saved password is unavailable or its connection settings could not be verified. Open Edit Connection and choose Enter Password to authorize this login.');
  return password;
}

function requirePasswordForTarget(cfg: ConnConfig, password?: string, saved?: ConnConfig) {
  // A new connection has no saved password to fall back on, so a cleared draft password must be entered again.
  if (password === undefined && (!saved || credentialTarget(cfg) !== credentialTarget(saved))) {
    throw new Error('Enter a password for the changed connection settings. Submit an empty password if the new target uses one.');
  }
}

type ConnectionDraft = { cfg: ConnConfig; password?: string };

const engines = [
  { label: 'MySQL', engine: 'mysql' },
  { label: 'MariaDB', engine: 'mariadb' },
  { label: 'PostgreSQL', engine: 'postgres' },
] as const;

async function promptEngine(current?: ConnConfig['engine']) {
  const selected = engines.find(item => item.engine === current);
  const options = selected ? [selected, ...engines.filter(item => item !== selected)] : engines;
  return (await vscode.window.showQuickPick(options,
    { placeHolder: 'Database engine', ignoreFocusOut: true }))?.engine;
}

function connectionFields(draft: ConnectionDraft, old?: ConnConfig) {
  const { cfg } = draft;
  const postgres = cfg.engine === 'postgres';
  const input = (label: string, value: string, accept: (value: string) => void, options: vscode.InputBoxOptions = {}) => ({
    label,
    description: options.password ? undefined : value,
    async edit() {
      const answer = await vscode.window.showInputBox({ prompt: label, value, ignoreFocusOut: true, ...options });
      if (answer === undefined) return false;
      accept(answer);
      return true;
    },
  });
  return [
    input('Connection name', cfg.name, v => { cfg.name = v.trim(); }, {
      validateInput: v => (v.trim() ? undefined : 'Enter a name'),
    }),
    input('Host', cfg.host, v => { cfg.host = v.trim(); }, {
      validateInput: v => (v.trim() ? undefined : 'Enter a host'),
    }),
    input('Port', String(cfg.port), v => { cfg.port = +v; }, {
      validateInput: v => (/^\d+$/.test(v) && +v > 0 && +v < 65536 ? undefined : 'Enter a port number'),
    }),
    input('User', cfg.user, v => { cfg.user = v; }, {
      validateInput: v => (v ? undefined : 'Enter a user name'),
    }),
    input(postgres ? 'Database' : 'Default schema', cfg.database ?? '', v => { cfg.database = v.trim() || undefined; }, {
      prompt: postgres ? 'Database (empty = same as the user name)' : 'Default schema (optional)',
    }),
    {
      label: 'Use SSL', description: effectiveSsl(cfg) ? (cfg.ca ? `Yes (CA: ${cfg.ca})` : 'Yes') : 'No',
      async edit() {
        const items = [
          { label: 'Yes', description: 'Server certificate signed by a public CA', ssl: true, ca: false },
          { label: 'Yes, with a CA certificate file…', description: cfg.ca, ssl: true, ca: true },
          { label: 'No', description: 'This machine only. The password and data are sent unencrypted', ssl: false, ca: false },
        ];
        // New connections use SSL, except to this machine, where test servers often have no certificate.
        const current = effectiveSsl(cfg) ? (cfg.ca ? 1 : 0) : 2;
        const pick = await vscode.window.showQuickPick([items[current], ...items.filter((_, i) => i !== current)],
          { placeHolder: 'Use SSL? The server certificate and host name are verified.', ignoreFocusOut: true });
        if (!pick) return false;
        let ca: string | undefined;
        let fingerprint: string | undefined;
        if (pick.ca) {
          const [file] = await vscode.window.showOpenDialog({
            title: 'CA certificate (PEM) that signed the server certificate', openLabel: 'Use CA Certificate',
            defaultUri: cfg.ca ? vscode.Uri.file(cfg.ca) : undefined,
          }) ?? [];
          if (!file) return false;
          ca = file.fsPath;
          ({ fingerprint } = await readCa(ca));
          if (ca !== old?.ca || fingerprint !== old.caFingerprint) {
            const approve = 'Approve CA';
            const answer = await vscode.window.showWarningMessage('Trust this private CA for the database connection?', {
              modal: true, detail: `${displayName(ca)}\nSHA-256 ${fingerprint}`,
            }, approve);
            if (answer !== approve) return false;
          }
        }
        cfg.ssl = pick.ssl;
        cfg.ca = ca;
        cfg.caFingerprint = fingerprint;
        return true;
      },
    },
    ...(postgres ? [{
      label: 'PostgreSQL session mode', description: hasPostgresSessionAffinity(cfg) ? 'Verified direct or session pool' : 'Unknown or transaction pool',
      async edit() {
        const choices = [
          { label: 'Unknown or transaction pool', description: 'Require an open transaction for production SQL that needs schema confirmation', affine: false },
          { label: 'Verified direct or session pool', description: 'I verified that this endpoint retains one PostgreSQL backend per connection', affine: true },
        ];
        if (hasPostgresSessionAffinity(cfg)) choices.reverse();
        const pick = await vscode.window.showQuickPick(choices, { placeHolder: 'PostgreSQL endpoint session mode', ignoreFocusOut: true });
        if (!pick) return false;
        cfg.postgresSessionAffinity = pick.affine ? endpointTarget(cfg) : undefined;
        return true;
      },
    }] : []),
    {
      label: 'Password', description: undefined,
      async edit() {
        if (old && credentialTarget(cfg) === credentialTarget(old)) {
          const keep = { label: 'Keep Saved Password' };
          const enter = { label: 'Enter Password', description: 'Submit an empty password to clear the saved password' };
          const pick = await vscode.window.showQuickPick(draft.password === undefined ? [keep, enter] : [enter, keep],
            { placeHolder: 'Password for this connection', ignoreFocusOut: true });
          if (!pick) return false;
          if (pick === keep) { draft.password = undefined; return true; }
        }
        return input('Password', draft.password ?? '', v => { draft.password = v; }, { password: true }).edit();
      },
    },
    {
      label: 'Production', description: cfg.production === true ? 'Yes' : cfg.production === false ? 'No' : 'Choose a setting',
      async edit() {
        const items = [
          { label: 'No', production: false },
          { label: 'Yes', description: 'Ask before running statements that can change data', production: true },
        ];
        // A localhost endpoint can be an SSH tunnel or proxy to a remote server, so protection is opt-out for every host.
        const pick = await vscode.window.showQuickPick(cfg.production === false ? items : items.reverse(),
          { placeHolder: 'Is this a production database? Choose Yes for databases reached through an SSH tunnel or local proxy.', ignoreFocusOut: true });
        if (!pick) return false;
        cfg.production = pick.production;
        return true;
      },
    },
  ];
}

/** Ask for connection details step by step. Returns undefined if the user escapes any step. */
export async function promptConnection(old?: ConnConfig): Promise<ConnectionDraft | undefined> {
  const engine = await promptEngine(old?.engine);
  if (!engine) return;
  const postgres = engine === 'postgres';
  const draft: ConnectionDraft = { cfg: old ? { ...old, engine } : {
    id: randomUUID(), name: '', engine, host: '127.0.0.1', port: postgres ? 5432 : 3306, user: postgres ? 'postgres' : 'root',
  } };
  for (const field of connectionFields(draft, old)) {
    if (field.label === 'Production' && old && endpointTarget(draft.cfg) !== endpointTarget(old)) draft.cfg.production = undefined;
    if (!(await field.edit())) return;
  }
  return draft;
}

export async function reviseConnection(draft: ConnectionDraft, old?: ConnConfig): Promise<boolean> {
  const { cfg } = draft;
  while (true) {
    const fields = connectionFields(draft, old);
    const field = await vscode.window.showQuickPick([
      { label: 'Retry Connection', edit: undefined },
      {
        label: 'Database engine', description: engines.find(item => item.engine === cfg.engine)?.label,
        async edit() { cfg.engine = (await promptEngine(cfg.engine)) ?? cfg.engine; },
      },
      ...fields,
    ], { placeHolder: 'Select a setting to edit or retry the connection', ignoreFocusOut: true });
    if (!field) return false;
    // A changed target needs its own Production choice before Retry can test it.
    if (!field.edit) {
      if (typeof cfg.production === 'boolean' || await fields.find(f => f.label === 'Production')!.edit()) return true;
      continue;
    }
    const target = credentialTarget(cfg);
    const productionTarget = endpointTarget(cfg);
    await field.edit();
    if (credentialTarget(cfg) !== target) draft.password = undefined;
    if (endpointTarget(cfg) !== productionTarget) cfg.production = undefined;
  }
}

const tableGroups = {
  columns: { label: 'Columns', icon: 'symbol-field' },
  indexes: { label: 'Indexes', icon: 'list-ordered' },
  foreignKeys: { label: 'Foreign Keys', icon: 'key' },
  triggers: { label: 'Triggers', icon: 'zap' },
};
type TableGroup = keyof typeof tableGroups;

export type Node =
  | { kind: 'connection'; cfg: ConnConfig }
  | { kind: 'schema'; cfg: ConnConfig; schema: string }
  | { kind: 'folder'; cfg: ConnConfig; schema: string; views: boolean }
  | { kind: 'table'; cfg: ConnConfig; schema: string; table: string; view: boolean }
  | { kind: 'tableGroup'; cfg: ConnConfig; schema: string; table: string; group: TableGroup }
  | { kind: 'column'; column: Column }
  | { kind: 'tableObject'; cfg: ConnConfig; schema: string; table: string; group: TableObjectKind; name: string };

const columnDescription = (c: Column) => c.type + (c.pk ? ' PK' : '');

function columnItem(c: Column): vscode.TreeItem {
  const it = new vscode.TreeItem(c.name);
  it.description = columnDescription(c);
  it.iconPath = new vscode.ThemeIcon(c.pk ? 'key' : 'symbol-field');
  return it;
}

interface NavigatorRow {
  label: string;
  description?: string;
  tooltip?: string;
  accessibleLabel?: string;
  icon: string | vscode.Uri | { light: vscode.Uri; dark: vscode.Uri };
}

/** The Schemas tree, including metadata groups under tables. */
export class Navigator {
  private conns: Connections;
  private readonly databaseIcon: { light: vscode.Uri; dark: vscode.Uri };
  private readonly spinnerIcon: { light: vscode.Uri; dark: vscode.Uri };
  private readonly connectedIcon: vscode.Uri;
  private readonly failedIcon: vscode.Uri;
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(conns: Connections, media: vscode.Uri) {
    this.conns = conns;
    this.databaseIcon = {
      light: vscode.Uri.joinPath(media, 'db.svg'),
      dark: vscode.Uri.joinPath(media, 'db-dark.svg'),
    };
    this.spinnerIcon = {
      light: vscode.Uri.joinPath(media, 'spinner.svg'),
      dark: vscode.Uri.joinPath(media, 'spinner-dark.svg'),
    };
    this.connectedIcon = vscode.Uri.joinPath(media, 'plug-green.svg');
    this.failedIcon = vscode.Uri.joinPath(media, 'plug-red.svg');
    conns.onChange(() => this.refresh());
  }
  refresh() { this.emitter.fire(); }

  key(n: Node) {
    switch (n.kind) {
      case 'connection': return `${n.cfg.id}:${this.conns.epochs.get(n.cfg.id) ?? 0}`;
      case 'schema': return n.schema;
      case 'folder': return n.views ? 'views' : 'tables';
      case 'table': return n.table;
      case 'tableGroup': return n.group;
      case 'column': return n.column.name;
      case 'tableObject': return n.name;
    }
  }

  row(n: Node): NavigatorRow {
    switch (n.kind) {
      case 'connection': {
        // Rendering every connection row must not reread every saved profile from disk.
        const state = this.conns.state(n.cfg.id), active = this.conns.activeId === n.cfg.id;
        const status = {
          reachable: 'Reachable',
          connecting: 'Connecting…',
          connected: 'Connected',
          failed: 'Connection failed',
          disconnected: 'Not connected',
        }[state];
        let icon: NavigatorRow['icon'];
        if (state === 'connecting') {
          const reduceMotion = vscode.workspace.getConfiguration('workbench').get<string>('reduceMotion');
          icon = reduceMotion === 'on' ? 'clock' : this.spinnerIcon;
        } else if (state === 'connected' || state === 'reachable') {
          icon = this.connectedIcon;
        } else if (state === 'failed') {
          icon = this.failedIcon;
        } else {
          icon = 'plug';
        }
        const tooltip = {
          connecting: status,
          connected: status,
          reachable: 'Last connection attempt succeeded. Expand to connect.',
          failed: `${status}. Expand to retry.`,
          disconnected: `${status}. Expand to connect.`,
        }[state];
        return {
          label: displayTreeLabel(n.cfg.name), description: active ? 'Selected' : undefined,
          accessibleLabel: `${displayTreeLabel(n.cfg.name)}${active ? ', selected' : ''}, ${status}`, tooltip, icon,
        };
      }
      case 'schema': {
        const isDefault = this.conns.defaults.get(n.cfg.id) === n.schema;
        return { label: displayTreeLabel(n.schema), description: isDefault ? 'Selected' : undefined, icon: this.databaseIcon };
      }
      case 'folder': return { label: n.views ? 'Views' : 'Tables', icon: 'multiple-windows' };
      case 'table': return { label: displayTreeLabel(n.table), icon: 'window' };
      case 'tableGroup': return tableGroups[n.group];
      case 'column': return { label: displayTreeLabel(n.column.name), description: columnDescription(n.column), icon: n.column.pk ? 'key' : 'symbol-field' };
      case 'tableObject': return { label: displayTreeLabel(n.name), icon: tableGroups[n.group].icon };
    }
  }

  getRoots(): Node[] {
    return this.conns.list().map(cfg => ({ kind: 'connection', cfg }));
  }

  isDisconnected(n: Node) { return n.kind === 'connection' && this.conns.isDisconnected(n.cfg.id); }

  async getChildren(n: Node, reconnect = false): Promise<Node[]> {
    if (n.kind === 'column' || n.kind === 'tableObject') return [];
    if (n.kind === 'schema') return [false, true].map(views => ({ kind: 'folder', cfg: n.cfg, schema: n.schema, views }));
    const { cfg } = n;
    if (n.kind === 'table' && !n.view) {
      const { schema, table } = n;
      return (Object.keys(tableGroups) as TableGroup[]).map(group => ({ kind: 'tableGroup', cfg, schema, table, group }));
    }
    try {
      // Expanding a connection opens its SQL session, whose state and default schema the tree shows.
      if (n.kind === 'connection') {
        if (this.isDisconnected(n)) {
          if (!reconnect) return [];
          this.conns.reconnect(cfg.id);
        }
        await this.conns.driver(cfg);
        if (this.isDisconnected(n)) return [];
      }
      const d = await this.conns.metadata(cfg);
      if (n.kind === 'connection') {
        const names = await schemas(d);
        if (cfg.engine === 'postgres') names.sort((a, b) => Number(b === 'public') - Number(a === 'public'));
        return names.map(schema => ({ kind: 'schema', cfg, schema }));
      }
      if (n.kind === 'folder') {
        return (await tables(d, n.schema)).filter(t => t.view === n.views)
          .map(t => ({ kind: 'table', cfg, schema: n.schema, table: t.name, view: t.view }));
      }
      if (n.kind === 'tableGroup' && n.group !== 'columns') {
        const { schema, table, group } = n;
        return (await d.tableObjects(schema, table, group)).map(name => ({ kind: 'tableObject', cfg, schema, table, group, name }));
      }
      return (await columns(d, n.schema, n.table)).map(column => ({ kind: 'column', column }));
    } catch (e) {
      vscode.window.showErrorMessage(`${errText(cfg.name)}: ${errText(e)}`);
      return [];
    }
  }
}

type InfoRow = Column | ObjectDetail | { codeLine: string };

/** The Information pane for the selected navigator object. */
export class ObjectInfo implements vscode.TreeDataProvider<InfoRow> {
  private rows: (Column | ObjectDetail)[] = [];
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  set(rows: (Column | ObjectDetail)[]) {
    this.rows = rows.map(row => 'code' in row && row.code ? { ...row, value: triggerSqlPreview(row.value) } : row);
    this.emitter.fire();
  }
  getTreeItem(row: InfoRow) {
    if ('pk' in row) return columnItem(row);
    if ('codeLine' in row) {
      const line = row.codeLine.replace(/^[ \t]+/, indent => indent.replaceAll('\t', '    ').replaceAll(' ', '\u00a0'));
      const item = new vscode.TreeItem(line || '\u00a0');
      item.tooltip = codeTooltip(row.codeLine);
      return item;
    }
    if (row.code) {
      const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.Expanded);
      item.tooltip = codeTooltip(row.value);
      return item;
    }
    const item = new vscode.TreeItem(row.label);
    item.description = row.value;
    item.tooltip = `${row.label}: ${row.value}`;
    return item;
  }
  getChildren(row?: InfoRow): InfoRow[] {
    if (!row) return this.rows;
    if ('code' in row && row.code) return row.value.split(/\r\n?|\n/).map(codeLine => ({ codeLine }));
    return [];
  }
}
