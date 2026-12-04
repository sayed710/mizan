export function setupDom() {
  const listeners = new Map();
  const makeEl = (tag = 'div') => {
    const attrs = new Map();
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      childNodes: [],
      children: [],
      style: {},
      options: [],
      ownerDocument: null,
      addEventListener: (type, fn) => {
        if (!listeners.has(node)) listeners.set(node, new Map());
        const m = listeners.get(node);
        if (!m.has(type)) m.set(type, []);
        m.get(type).push(fn);
      },
      removeEventListener: () => {},
      appendChild: (child) => {
        node.childNodes.push(child);
        child.parentNode = node;
        if (child.tagName === 'OPTION') node.options.push(child);
        return child;
      },
      removeChild: (child) => {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) node.childNodes.splice(idx, 1);
        const optIdx = node.options.indexOf(child);
        if (optIdx >= 0) node.options.splice(optIdx, 1);
        return child;
      },
      insertBefore: (child) => {
        node.childNodes.push(child);
        child.parentNode = node;
        if (child.tagName === 'OPTION') node.options.push(child);
        return child;
      },
      setAttribute: (name, value) => {
        const lower = String(name).toLowerCase();
        const str = String(value);
        attrs.set(lower, str);
        if (lower === 'class') node.className = str;
        if (lower === 'colspan') node.colSpan = Number(str);
        if (lower === 'rowspan') node.rowSpan = Number(str);
      },
      getAttribute: (name) => attrs.get(String(name).toLowerCase()) ?? null,
      removeAttribute: (name) => { attrs.delete(String(name).toLowerCase()); },
      focus: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      get textContent() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
      set textContent(v) {
        this.childNodes = v ? [{ nodeType: 3, nodeValue: String(v) }] : [];
      },
    };
    return node;
  };
  globalThis.HTMLIFrameElement = class HTMLIFrameElement {};
  globalThis.document = {
    nodeType: 9,
    nodeName: '#document',
    visibilityState: 'hidden',
    documentElement: makeEl('html'),
    createElement: (tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: text }),
    createComment: () => ({ nodeType: 8 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.window = globalThis;
  const windowListeners = new Map();
  globalThis.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.dispatchEvent = (event) => {
    for (const fn of windowListeners.get(event?.type) ?? []) fn(event);
    return true;
  };
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init = {}) {
        super(type, init);
        this.detail = init.detail;
      }
    };
  }
  if (!globalThis.location) {
    globalThis.location = { hash: '', replace(h) { this.hash = h; } };
  }
  globalThis.print = () => {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return { makeEl };
}

export function find(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.childNodes ?? []) {
    const res = find(child, predicate);
    if (res) return res;
  }
  return null;
}

/** Poll `check()` inside `React.act` until it returns truthy or `timeoutMs` elapses. */
export async function waitFor(React, check, { timeoutMs = 30_000, intervalMs = 10 } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value || performance.now() >= deadline) return value;
    await React.act(() => new Promise((resolve) => setTimeout(resolve, intervalMs)));
  }
}


