import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { Navigator, Node } from './navigator.ts';

export const schemasViewId = 'dbClient.navigator';
const expansionStateKey = 'dbClient.schemas.expandedPaths';
const maxExpandedPaths = 64;
const maxExpansionPathLength = 2_048;
const maxCatalogRows = 4_096;
const maxCatalogBytes = 4 * 1024 * 1024;
const maxBranchRows = 1_024;
const maxBranchBytes = maxCatalogBytes / 2;
const displayLimit = 'Catalog display limit reached. Collapse other branches and refresh Schemas, or use a SQL query to filter the catalog.';

interface Branch {
  id: number;
  key: string;
  path: string;
  node: Node;
  children: Branch[];
  bytes: number;
  expanded: boolean;
  limited?: boolean;
  failed?: boolean;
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
  private ready = false;
  private restored = false;
  private implicitRoot?: Branch;
  private catalogRows = 0;
  private catalogBytes = 0;
  private readonly pending = new Map<Branch, boolean>();
  private active?: { branch: Branch; controller: AbortController };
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
    const saved = workspaceState.get<unknown>(expansionStateKey, []);
    this.expandedPaths = new Set(Array.isArray(saved) ? saved.slice(-maxExpandedPaths)
      .filter(path => typeof path === 'string' && path.length <= maxExpansionPathLength) : []);
    if (Array.isArray(saved) && saved.length !== this.expandedPaths.size) this.saveExpansion();
    this.changes = navigator.onDidChangeTreeData(() => this.syncRoots());
    this.syncRoots();
  }

  get visible() { return this.view?.visible ?? false; }

  private get singleConnection() { return this.roots.length === 1 ? this.roots[0] : undefined; }

  visibleNode(id: unknown) {
    return this.visible && typeof id === 'number' ? this.rows.get(id)?.node : undefined;
  }

  dispose() {
    this.changes.dispose();
    this.view = undefined;
    this.releaseCatalog();
    this.selection.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.releaseCatalog();
    this.view = view;
    const w = view.webview, nonce = randomBytes(16).toString('hex');
    const uri = (file: string) => w.asWebviewUri(vscode.Uri.joinPath(this.media, file));
    w.options = { enableScripts: true, localResourceRoots: [this.media] };
    const messages = w.onDidReceiveMessage(message => {
      if (view === this.view) this.receive(message);
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view !== this.view) return;
      if (view.visible) this.loadRoots();
      else this.releaseCatalog();
    });
    view.onDidDispose(() => {
      messages.dispose();
      visibility.dispose();
      if (view === this.view) {
        this.view = undefined;
        this.releaseCatalog();
      }
    });
    w.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource}; font-src ${w.cspSource}; style-src ${w.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('schemas.css')}"><title>Schemas</title></head>
<body><p id="database-status" role="status" tabindex="-1" hidden></p>
<div id="tree" role="tree" aria-label="Schemas"></div>
<button id="add-connection" type="button" hidden>Add Connection</button>
<script nonce="${nonce}" src="${uri('schemas.js')}"></script></body></html>`;
  }

  refresh() {
    this.pending.clear();
    this.active?.controller.abort();
    this.syncRoots(false);
    const single = this.singleConnection;
    if (single && !this.navigator.isDisconnected(single.node)) this.implicitRoot = single;
    this.loadRoots();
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
    void this.workspaceState.update(expansionStateKey, [...this.expandedPaths]).then(undefined, () => {
      console.error('Could not save Schemas tree expansion.');
    });
  }

  private syncRoots(loadSingle = true) {
    const previous = this.singleConnection;
    this.roots = this.reconcile(this.roots, this.navigator.getRoots());
    const single = this.singleConnection;
    if (!!single !== !!previous) {
      void vscode.commands.executeCommand('setContext', 'dbClient.singleConnection', !!single);
    }
    if (single !== previous) {
      this.implicitRoot = undefined;
      if (previous && !previous.expanded && this.roots.includes(previous)) this.clearChildren(previous);
      // An epoch change for the same connection requires an explicit refresh or expansion.
      if (single && single.path !== previous?.path && !this.navigator.isDisconnected(single.node)) {
        this.implicitRoot = single;
        if (loadSingle) this.enqueue(single);
      }
    }
    this.render();
    if (loadSingle) void this.loadPending();
  }

  private reconcile(previous: Branch[], nodes: Node[], parent?: Branch): Branch[] {
    const previousByKey = new Map(previous.map(branch => [branch.key, branch]));
    const incoming = new Map(nodes.map(node => [this.navigator.key(node), node]));
    for (const branch of previous) {
      if (!incoming.has(branch.key)) this.evict(branch);
    }
    const branches: Branch[] = [];
    let branchBytes = 0;
    let limited = false;
    for (const [key, node] of incoming) {
      const existing = previousByKey.get(key);
      const segment = JSON.stringify(node.kind === 'connection' ? node.cfg.id : key);
      const path = existing?.path ?? (parent ? `${parent.path}/${segment}` : segment);
      const detail = node.kind === 'column' ? node.column.type.length + (node.column.collation?.length ?? 0) : 0;
      const bytes = parent ? 2 * (path.length + key.length + detail) : 0;
      const addedRows = parent && !existing ? 1 : 0;
      const addedBytes = bytes - (existing?.bytes ?? 0);
      if (parent && (branches.length >= maxBranchRows || branchBytes + bytes > maxBranchBytes ||
          this.catalogRows + addedRows > maxCatalogRows || this.catalogBytes + addedBytes > maxCatalogBytes)) {
        if (existing) this.evict(existing);
        limited = true;
        continue;
      }
      this.catalogRows += addedRows;
      this.catalogBytes += addedBytes;
      branchBytes += bytes;
      // Restore roots once on view startup so an invalidated session cannot trigger a reconnect loop.
      const expanded = !!parent && canExpand(node) && this.expandedPaths.has(path);
      const branch = existing ?? { id: ++this.nextId, key, path, node, children: [], expanded, bytes };
      branch.node = node;
      branch.bytes = bytes;
      branches.push(branch);
    }
    if (parent) parent.limited = limited;
    return branches;
  }

  private clearChildren(branch: Branch) {
    this.pending.delete(branch);
    if (this.active?.branch === branch) this.active.controller.abort();
    for (const child of branch.children) this.evict(child);
    branch.children = [];
    branch.limited = branch.failed = false;
  }

  private evict(branch: Branch) {
    this.clearChildren(branch);
    if (branch.bytes) this.catalogRows--;
    this.catalogBytes -= branch.bytes;
  }

  private releaseCatalog() {
    this.ready = false;
    for (const root of this.roots) this.clearChildren(root);
    this.rows.clear();
    this.select(undefined);
  }

  private enqueue(branch: Branch, reconnect = false) {
    if (!this.visible || !this.ready || (!reconnect && this.navigator.isDisconnected(branch.node))) return;
    this.pending.set(branch, reconnect || this.pending.get(branch) === true);
  }

  private loadRoots() {
    for (const root of this.roots) {
      if (root.expanded || root === this.implicitRoot) this.enqueue(root);
    }
    this.render();
    void this.loadPending();
  }

  private async loadPending() {
    if (this.active || !this.visible || !this.ready) return;
    let next = this.pending.entries().next().value;
    // User expansion takes precedence over restoring saved branches.
    for (const request of this.pending) {
      if (request[1]) { next = request; break; }
    }
    if (!next) return;
    const [branch, reconnect] = next;
    this.pending.delete(branch);
    const controller = new AbortController();
    this.active = { branch, controller };
    try {
      const nodes = await this.navigator.getChildren(branch.node, reconnect, controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      branch.failed = !nodes;
      if (!nodes) return;
      branch.children = this.reconcile(branch.children, nodes, branch);
      for (const child of branch.children) {
        if (child.expanded) this.enqueue(child);
      }
    } finally {
      this.active = undefined;
      this.render();
      void this.loadPending();
    }
  }

  private select(id: number | undefined) {
    if (id === this.selected) return;
    this.selected = id;
    this.selection.fire(this.visibleNode(id));
  }

  private receive(message: { type?: unknown; id?: unknown } | undefined) {
    if (message?.type === 'ready') {
      if (this.ready) return this.render();
      this.ready = true;
      if (!this.restored) {
        this.restored = true;
        for (const root of this.roots) root.expanded = !this.navigator.isDisconnected(root.node) && this.expandedPaths.has(root.path);
      }
      return this.loadRoots();
    }
    if (!this.visible || !this.ready) return;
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
        this.expandedPaths.delete(branch.path);
        if (branch.expanded && branch.path.length <= maxExpansionPathLength) {
          this.expandedPaths.add(branch.path);
          if (this.expandedPaths.size > maxExpandedPaths) this.expandedPaths.delete(this.expandedPaths.values().next().value!);
        }
        this.saveExpansion();
        if (branch.expanded) this.enqueue(branch, true);
        else this.clearChildren(branch);
        this.render();
        void this.loadPending();
        break;
      case 'action':
        if (node.kind === 'schema') void vscode.commands.executeCommand('dbClient.newQuery', node);
        if (node.kind === 'table') void vscode.commands.executeCommand('dbClient.selectRows', node);
        break;
    }
  }

  private render() {
    if (!this.visible || !this.view || !this.ready) return;
    this.rows.clear();
    const rows: VisibleRow[] = [];
    const webview = this.view.webview;
    let limited = false;
    const loading = (branch: Branch) => this.pending.has(branch) ||
      (this.active?.branch === branch && !this.active.controller.signal.aborted);
    const visit = (branches: Branch[], depth: number, parent?: number) => {
      for (const [index, branch] of branches.entries()) {
        this.rows.set(branch.id, branch);
        limited ||= !!branch.limited;
        const { icon, ...item } = this.navigator.row(branch.node);
        const status = branch.failed ? 'Could not load' : branch.limited ? 'Display limit reached' : undefined;
        rows.push({
          ...item, description: [item.description, status].filter(Boolean).join(' · '),
          accessibleLabel: item.accessibleLabel && [item.accessibleLabel, status].filter(Boolean).join(', '),
          id: branch.id, parent, depth, index, siblings: branches.length, kind: branch.node.kind,
          icon: typeof icon === 'string' ? icon
            : icon instanceof vscode.Uri ? webview.asWebviewUri(icon).toString()
              : {
                light: webview.asWebviewUri(icon.light).toString(), dark: webview.asWebviewUri(icon.dark).toString(),
              },
          expanded: canExpand(branch.node) ? branch.expanded : undefined, loading: loading(branch),
        });
        if (branch.expanded) visit(branch.children, depth + 1, branch.id);
      }
    };
    const single = this.singleConnection;
    const flattened = single && (single.expanded || single === this.implicitRoot) && !this.navigator.isDisconnected(single.node) ? single : undefined;
    visit(flattened?.children ?? this.roots, 0);
    if (this.selected !== undefined && !this.rows.has(this.selected)) this.select(undefined);
    const workbench = vscode.workspace.getConfiguration('workbench');
    void webview.postMessage({
      type: 'rows', rows, selected: this.selected,
      hasConnections: this.roots.length > 0, loadingDatabases: !!flattened && loading(flattened),
      notice: limited || flattened?.limited ? displayLimit
        : flattened?.failed ? 'Could not load databases. Refresh Schemas to retry.' : undefined,
      expandOnClick: workbench.get('tree.expandMode') !== 'doubleClick',
      indentGuides: workbench.get('tree.renderIndentGuides', 'onHover'),
      modernUI: workbench.get('experimental.modernUI', false),
    }).then(undefined, () => {});
  }
}
