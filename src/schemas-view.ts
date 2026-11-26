import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { Navigator, Node } from './navigator.ts';

export const schemasViewId = 'dbClient.navigator';
const expansionStateKey = 'dbClient.schemas.expandedPaths';

interface Branch {
  id: number;
  key: string;
  path: string;
  node: Node;
  children: Branch[];
  expanded: boolean;
  loading: boolean;
  request: number;
}

interface VisibleRow extends Omit<ReturnType<Navigator['row']>, 'icon'> {
  id: number;
  parent?: number;
  depth: number;
  index: number;
  siblings: number;
  kind: Node['kind'];
  expanded?: boolean;
  loading: boolean;
  icon: string | { light: string; dark: string };
}

const canExpand = (node: Node) => node.kind !== 'column' && node.kind !== 'tableObject';

/** Owns the expanded branches and passes only row display data to the webview. */
export class SchemasView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private roots: Branch[] = [];
  private rows = new Map<number, Branch>();
  private nextId = 0;
  private selected?: number;
  private restored = false;
  private readonly expandedPaths: Set<string>;
  private readonly selection = new vscode.EventEmitter<Node | undefined>();
  private readonly changes: vscode.Disposable;
  private readonly navigator: Navigator;
  private readonly media: vscode.Uri;
  private readonly workspaceState: vscode.Memento;
  readonly onDidChangeSelection = this.selection.event;

  constructor(navigator: Navigator, media: vscode.Uri, workspaceState: vscode.Memento) {
    this.navigator = navigator;
    this.media = media;
    this.workspaceState = workspaceState;
    this.expandedPaths = new Set(workspaceState.get<string[]>(expansionStateKey, []));
    this.changes = navigator.onDidChangeTreeData(() => this.syncRoots());
    this.syncRoots();
  }

  get visible() { return this.view?.visible ?? false; }

  private get singleConnection() { return this.roots.length === 1 ? this.roots[0] : undefined; }

  visibleNode(id: unknown) {
    return typeof id === 'number' ? this.rows.get(id)?.node : undefined;
  }

  dispose() {
    this.changes.dispose();
    this.selection.dispose();
    this.view = undefined;
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const w = view.webview, nonce = randomBytes(16).toString('hex');
    const uri = (file: string) => w.asWebviewUri(vscode.Uri.joinPath(this.media, file));
    w.options = { enableScripts: true, localResourceRoots: [this.media] };
    const messages = w.onDidReceiveMessage(message => this.receive(message));
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) this.render();
    });
    view.onDidDispose(() => {
      messages.dispose();
      visibility.dispose();
      this.view = undefined;
    });
    w.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource}; font-src ${w.cspSource}; style-src ${w.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('schemas.css')}"><title>Schemas</title></head>
<body><div id="tree" role="tree" aria-label="Schemas"></div>
<button id="add-connection" type="button" hidden>Add Connection</button>
<p id="database-status" role="status" tabindex="-1" hidden></p>
<script nonce="${nonce}" src="${uri('schemas.js')}"></script></body></html>`;
  }

  refresh() {
    this.syncRoots(false);
    for (const root of this.roots) {
      if (root.expanded || root === this.singleConnection) void this.load(root);
    }
  }

  forgetConnection(id: string) {
    const path = JSON.stringify(id);
    const size = this.expandedPaths.size;
    for (const expanded of this.expandedPaths) {
      if (expanded === path || expanded.startsWith(`${path}/`)) this.expandedPaths.delete(expanded);
    }
    if (this.expandedPaths.size !== size) this.saveExpansion();
  }

  private saveExpansion() {
    void this.workspaceState.update(expansionStateKey, [...this.expandedPaths]).then(undefined, error => {
      console.error('Could not save Schemas tree expansion.', error);
    });
  }

  private syncRoots(loadSingle = true) {
    const previous = this.singleConnection?.node;
    this.roots = this.reconcile(this.roots, this.navigator.getRoots());
    const single = this.singleConnection;
    if (!!single !== !!previous) {
      void vscode.commands.executeCommand('setContext', 'dbClient.singleConnection', !!single);
    }
    if (loadSingle && this.restored && single?.node.kind === 'connection' &&
        (previous?.kind !== 'connection' || previous.cfg.id !== single.node.cfg.id) && !single.loading) {
      return void this.load(single);
    }
    this.render();
  }

  private reconcile(previous: Branch[], nodes: Node[], parent?: Branch): Branch[] {
    const branches = new Map(previous.map(branch => [branch.key, branch]));
    return nodes.map(node => {
      // A new connection epoch invalidates the old expanding branch and any pending reads.
      const key = this.navigator.key(node);
      const existing = branches.get(key);
      if (existing) {
        existing.node = node;
        return existing;
      }
      const segment = JSON.stringify(node.kind === 'connection' ? node.cfg.id : key);
      const path = parent ? `${parent.path}/${segment}` : segment;
      // Restore roots once on view startup so an invalidated session cannot trigger a reconnect loop.
      const expanded = !!parent && canExpand(node) && this.expandedPaths.has(path);
      return { id: ++this.nextId, key, path, node, children: [], expanded, loading: false, request: 0 };
    });
  }

  private async load(branch: Branch, reconnect = false) {
    const isOpen = () => branch === this.singleConnection || (branch.expanded && this.rows.has(branch.id));
    if (!isOpen() || (!reconnect && this.navigator.isDisconnected(branch.node))) return;
    const request = ++branch.request;
    branch.loading = true;
    this.render();
    const nodes = await this.navigator.getChildren(branch.node, reconnect);
    if (request !== branch.request) return;
    branch.loading = false;
    if (!isOpen()) return;
    branch.children = this.reconcile(branch.children, nodes, branch);
    this.render();
    for (const child of branch.children) {
      if (child.expanded) void this.load(child);
    }
  }

  private select(id: number | undefined) {
    if (id === this.selected) return;
    this.selected = id;
    this.selection.fire(this.visibleNode(id));
  }

  private receive(message: { type?: unknown; id?: unknown } | undefined) {
    if (message?.type === 'ready') {
      if (this.restored) return this.render();
      this.restored = true;
      for (const root of this.roots) root.expanded = this.expandedPaths.has(root.path);
      return this.refresh();
    }
    if (message?.type === 'add') return void vscode.commands.executeCommand('dbClient.addConnection');
    if (typeof message?.id !== 'number') return;
    const branch = this.rows.get(message.id);
    if (!branch) return;
    const node = branch.node;
    switch (message.type) {
      case 'select':
        this.select(branch.id);
        break;
      case 'toggle':
        if (!canExpand(node)) return;
        branch.expanded = !branch.expanded;
        if (branch.expanded) this.expandedPaths.add(branch.path);
        else this.expandedPaths.delete(branch.path);
        this.saveExpansion();
        if (branch.expanded) return void this.load(branch, true);
        branch.request++;
        branch.loading = false;
        this.render();
        break;
      case 'action':
        if (node.kind === 'schema') void vscode.commands.executeCommand('dbClient.newQuery', node);
        if (node.kind === 'table') void vscode.commands.executeCommand('dbClient.selectRows', node);
        break;
    }
  }

  private render() {
    this.rows.clear();
    const rows: VisibleRow[] = [];
    const webview = this.visible ? this.view?.webview : undefined;
    const visit = (branches: Branch[], depth: number, parent?: number) => {
      for (const [index, branch] of branches.entries()) {
        this.rows.set(branch.id, branch);
        if (webview) {
          const { icon, ...item } = this.navigator.row(branch.node);
          rows.push({
            ...item,
            id: branch.id, parent, depth, index, siblings: branches.length, kind: branch.node.kind,
            icon: typeof icon === 'string' ? icon
              : icon instanceof vscode.Uri ? webview.asWebviewUri(icon).toString()
                : {
                  light: webview.asWebviewUri(icon.light).toString(), dark: webview.asWebviewUri(icon.dark).toString(),
                },
            expanded: canExpand(branch.node) ? branch.expanded : undefined, loading: branch.loading,
          });
        }
        if (branch.expanded) visit(branch.children, depth + 1, branch.id);
      }
    };
    const single = this.singleConnection;
    visit(single && !this.navigator.isDisconnected(single.node) ? single.children : this.roots, 0);
    if (this.selected !== undefined && !this.rows.has(this.selected)) this.select(undefined);
    if (webview) {
      const workbench = vscode.workspace.getConfiguration('workbench');
      void webview.postMessage({
        type: 'rows', rows, selected: this.selected,
        hasConnections: this.roots.length > 0, loadingDatabases: single?.loading ?? false,
        expandOnClick: workbench.get('tree.expandMode') !== 'doubleClick',
        indentGuides: workbench.get('tree.renderIndentGuides', 'onHover'),
        modernUI: workbench.get('experimental.modernUI', false),
      });
    }
  }
}
