(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const tree = document.getElementById('tree');
  const addConnection = document.getElementById('add-connection');
  const databaseStatus = document.getElementById('database-status');
  // Default product icons from the bundled Codicon font.
  const codicons = {
    'chevron-down': '\ueab4',
    plug: '\ueb2d',
    clock: '\uea82',
    'multiple-windows': '\ueb23',
    window: '\ueb7f',
    'symbol-field': '\ueb5f',
    'list-ordered': '\ueb16',
    key: '\ueb11',
    zap: '\uea86',
    'new-file': '\uea7f',
    'list-selection': '\ueb85',
    loading: '\ueb19',
  };

  let rows = [];
  let elements = new Map();
  let guidesByParent = new Map();
  let activeGuides;
  let focused;
  let selected;
  let expandOnClick = true;
  let prefix = '';
  let lastKey = 0;

  function glyph(name) {
    const icon = document.createElement('span');
    icon.className = 'codicon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = codicons[name];
    return icon;
  }

  function makeGuides(parents) {
    const indent = document.createElement('span');
    indent.className = 'indent-guides';
    indent.setAttribute('aria-hidden', 'true');
    for (const parent of parents) {
      const guide = document.createElement('span');
      guide.className = 'indent-guide';
      if (!guidesByParent.has(parent)) guidesByParent.set(parent, []);
      guidesByParent.get(parent).push(guide);
      indent.append(guide);
    }
    return indent;
  }

  function updateActiveGuides() {
    const row = rows.find(row => row.id === (selected ?? focused));
    const guides = guidesByParent.get(row?.id) ?? guidesByParent.get(row?.parent);
    if (guides === activeGuides) return;
    activeGuides?.forEach(guide => guide.classList.remove('active'));
    guides?.forEach(guide => guide.classList.add('active'));
    activeGuides = guides;
  }

  function text(className, value) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = value;
    span.title = value;
    return span;
  }

  function makeRow(row, parents) {
    const element = document.createElement('div');
    element.className = 'tree-row';
    element.dataset.id = row.id;
    element.tabIndex = row.id === focused ? 0 : -1;
    element.setAttribute('role', 'treeitem');
    element.setAttribute('aria-level', row.depth + 1);
    element.setAttribute('aria-posinset', row.index + 1);
    element.setAttribute('aria-setsize', row.siblings);
    element.setAttribute('aria-selected', row.id === selected);
    const label = row.accessibleLabel ?? [row.label, row.description].filter(Boolean).join(', ');
    element.setAttribute('aria-label', row.loading ? `${label}, loading` : label);
    element.style.setProperty('--depth', row.depth);
    if (row.expanded !== undefined) element.setAttribute('aria-expanded', row.expanded);
    if (row.loading) element.setAttribute('aria-busy', 'true');
    if (parents.length) element.append(makeGuides(parents));

    const twistie = document.createElement('span');
    twistie.className = 'twistie';
    if (row.expanded !== undefined) twistie.append(glyph(row.loading ? 'loading' : 'chevron-down'));

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (row.tooltip) icon.title = row.tooltip;
    if (typeof row.icon === 'string' && Object.hasOwn(codicons, row.icon)) {
      icon.append(glyph(row.icon));
    } else if (row.icon) {
      const sources = typeof row.icon === 'string' ? { asset: row.icon } : row.icon;
      for (const [theme, src] of Object.entries(sources)) {
        const image = document.createElement('img');
        image.alt = '';
        image.className = theme;
        image.src = src;
        icon.append(image);
      }
    }
    const rowText = document.createElement('span');
    rowText.className = 'row-text';
    rowText.append(text('label', row.label));
    if (row.description) rowText.append(text('description', row.description));
    element.append(twistie, icon, rowText);

    const inlineAction = row.kind === 'schema' || row.kind === 'table';
    if (inlineAction || row.kind === 'connection') {
      element.dataset.vscodeContext = JSON.stringify({
        webviewSection: row.kind, dbClientNodeId: row.id, preventDefaultContextMenuItems: true,
      });
    }
    if (inlineAction) {
      const button = document.createElement('button');
      const title = row.kind === 'schema' ? 'New Query' : 'Select Rows';
      button.className = 'row-action';
      button.type = 'button';
      button.tabIndex = -1;
      button.title = title;
      button.setAttribute('aria-label', title);
      button.append(glyph(row.kind === 'schema' ? 'new-file' : 'list-selection'));
      element.append(button);
    }
    return element;
  }

  function render(message) {
    const active = document.activeElement;
    const restoreFocus = tree.contains(active) || active === addConnection || active === databaseStatus;
    const previous = rows.find(row => row.id === focused);
    const ids = new Set(message.rows.map(row => row.id));
    rows = message.rows;
    expandOnClick = message.expandOnClick;
    tree.classList.toggle('modern', message.modernUI === true);
    tree.dataset.indentGuides = message.indentGuides ?? 'onHover';
    if (!ids.has(selected)) selected = message.selected;
    if (!ids.has(focused)) focused = ids.has(previous?.parent) ? previous.parent : selected ?? rows[0]?.id;

    elements = new Map();
    guidesByParent = new Map();
    activeGuides = undefined;
    const parents = [];
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      parents.length = row.depth;
      const element = makeRow(row, message.indentGuides === 'none' ? [] : parents);
      parents.push(row.id);
      elements.set(row.id, element);
      fragment.append(element);
    }
    tree.replaceChildren(fragment);
    updateActiveGuides();
    tree.hidden = !rows.length;
    addConnection.hidden = message.hasConnections;
    databaseStatus.hidden = !!rows.length || !message.hasConnections;
    databaseStatus.textContent = databaseStatus.hidden ? ''
      : message.loadingDatabases ? 'Loading databases…' : 'No databases to display.';
    if (restoreFocus) {
      (elements.get(focused) ?? (addConnection.hidden ? databaseStatus : addConnection)).focus({ preventScroll: true });
    }
  }

  function focusRow(element) {
    const id = Number(element.dataset.id);
    const oldFocus = elements.get(focused);
    if (oldFocus) oldFocus.tabIndex = -1;
    focused = id;
    element.tabIndex = 0;
    element.focus();
    if (selected === id) return;
    elements.get(selected)?.setAttribute('aria-selected', 'false');
    selected = id;
    element.setAttribute('aria-selected', 'true');
    updateActiveGuides();
    vscode.postMessage({ type: 'select', id });
  }

  function toggle(element) {
    if (element.hasAttribute('aria-expanded')) vscode.postMessage({ type: 'toggle', id: Number(element.dataset.id) });
  }

  tree.addEventListener('click', event => {
    const element = event.target.closest('.tree-row');
    if (!element) return;
    focusRow(element);
    if (event.target.closest('.row-action')) {
      vscode.postMessage({ type: 'action', id: Number(element.dataset.id) });
    } else if (event.detail <= 1 && (expandOnClick || event.target.closest('.twistie'))) {
      toggle(element);
    } else if (!expandOnClick && event.detail === 2 && !event.target.closest('.twistie')) {
      toggle(element);
    }
  });

  tree.addEventListener('contextmenu', event => {
    const element = event.target.closest('.tree-row');
    if (element) focusRow(element);
  });

  // VS Code runs its own Undo, Redo and Save for these keys when a webview lets them through, on the active query document.
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && /^[syz]$/i.test(/^[a-z]$/i.test(event.key) ? event.key : event.code.slice(3))) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  tree.addEventListener('keydown', event => {
    const element = event.target.closest('.tree-row');
    if (!element || event.target !== element || event.ctrlKey || event.metaKey || event.altKey) return;
    const id = Number(element.dataset.id);
    const expanded = element.getAttribute('aria-expanded');
    const index = rows.findIndex(row => row.id === id);
    const row = rows[index];
    let destination;
    switch (event.key) {
      case 'ArrowUp': destination = rows[index - 1]; break;
      case 'ArrowDown': destination = rows[index + 1]; break;
      case 'Home': destination = rows[0]; break;
      case 'End': destination = rows.at(-1); break;
      case 'ArrowLeft':
        if (expanded === 'true') toggle(element);
        else if (row.parent !== undefined) destination = rows.find(candidate => candidate.id === row.parent);
        break;
      case 'ArrowRight':
        if (expanded === 'false') toggle(element);
        else if (rows[index + 1]?.parent === id) destination = rows[index + 1];
        break;
      case 'Enter':
        focusRow(element);
        toggle(element);
        break;
      case ' ': focusRow(element); break;
      case 'F10':
        if (!event.shiftKey) return;
      case 'ContextMenu': {
        const { left, bottom } = element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left + 24, clientY: bottom }));
        break;
      }
      default: {
        if (event.key.length !== 1) return;
        const now = performance.now();
        prefix = `${now - lastKey < 650 ? prefix : ''}${event.key.toLocaleLowerCase()}`;
        lastKey = now;
        const search = [...rows.slice(prefix.length === 1 ? index + 1 : index), ...rows.slice(0, index + 1)];
        destination = search.find(candidate => candidate.label.toLocaleLowerCase().startsWith(prefix));
      }
    }
    event.preventDefault();
    if (destination) focusRow(elements.get(destination.id));
  });

  addConnection.addEventListener('click', () => vscode.postMessage({ type: 'add' }));
  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'rows') render(data);
  });
  vscode.postMessage({ type: 'ready' });
})();
