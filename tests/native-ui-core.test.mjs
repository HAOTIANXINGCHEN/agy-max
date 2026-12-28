import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

function createMockNode(tag = 'div') {
  const attrs = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    dataset: {},
    className: '',
    children: [],
    parentElement: null,
    nextSibling: null,
    isConnected: true,
    insertCount: 0,
    style: { setProperty() {}, removeProperty() {} },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    toggleAttribute(k, force) {
      if (force === undefined ? !attrs.has(k) : force) attrs.set(k, '');
      else attrs.delete(k);
    },
    hasAttribute(k) { return attrs.has(k); },
    closest() { return null; },
    append() {},
    appendChild(child) { return this.insertBefore(child, null); },
    insertBefore(child, before) {
      this.insertCount++;
      if (child.parentElement && child.parentElement !== this) {
        const prev = child.parentElement;
        const prevIdx = prev.children.indexOf(child);
        if (prevIdx >= 0) prev.children.splice(prevIdx, 1);
        prev._syncSiblings();
      }
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentElement = this;
      child.isConnected = true;
      if (before && this.children.includes(before)) this.children.splice(this.children.indexOf(before), 0, child);
      else this.children.push(child);
      this._syncSiblings();
      return child;
    },
    remove() {
      if (!this.parentElement) { this.isConnected = false; return; }
      const parent = this.parentElement;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentElement = null;
      this.nextSibling = null;
      this.isConnected = false;
      parent._syncSiblings();
    },
    _syncSiblings() {
      this.children.forEach((child, i) => { child.nextSibling = this.children[i + 1] || null; });
    }
  };
  return node;
}

function createHarness({ pathname = '/c/conv-1', nowRef = { value: 100_000 }, hostHandler = null, beforeBoot = null } = {}) {
  const Wrap = ({ children }) => children;
  const head = createMockNode('head');
  const body = createMockNode('body');
  const documentElement = createMockNode('html');
  class FakeDate extends Date {
    static now() { return nowRef.value; }
  }
  const context = vm.createContext({
    Date: FakeDate,
    document: {
      readyState: 'complete',
      title: '',
      head,
      body,
      documentElement,
      createElement: tag => createMockNode(tag),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname, search: '' },
    navigator: { userAgent: 'Antigravity/2.43.0' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    URL,
    URLSearchParams,
    queueMicrotask,
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    React: { createElement: (type, props, ...children) => ({ type, props, children }), Fragment: 'f' },
    ReactDOM: { createRoot: mount => ({ render() {}, unmount() { mount._unmounted = true; } }) },
    HC: Wrap, IC: Wrap, JC: Wrap, KC: Wrap, GC: Wrap, Uy: Wrap, dq: Wrap, k0: Wrap, Sy: Wrap,
    __agyNativeDefaults: { enabled: true, contextRing: true },
    __agyInitialSettings: { enabled: true, contextRing: true },
    __agyNativeAdapter: { wrap: el => el, installPage: () => true },
    __agyInstalledModules: ['test-mod'],
    __agyPowertoolsHost(raw) {
      if (!hostHandler) return;
      const req = JSON.parse(raw);
      queueMicrotask(() => context.__agyPowertoolsReceive?.(req.id, hostHandler(req)));
    }
  });
  vm.runInContext(read('../packages/core/client-bus.js'), context);
  let kit = null;
  context.__agyModuleBus.onHook('host.ready', 'test-mod', (_value, { kit: k }) => { kit = k; });
  context.__agyModuleBus.registerConversationPanel('test-mod', { id: 'test-panel', sync() {} });
  beforeBoot?.(context.__agyModuleBus, context.__agyNativeAdapter);
  vm.runInContext(read('../lib/native-ui.js'), context);
  return { context, kit };
}

test('renderRoot preserves foreign siblings in shared containers, yields to contention, and recovers detached or reparented roots', () => {
  const nowRef = { value: 500_000 };
  const { context, kit } = createHarness({ nowRef });
  const container = createMockNode('div');
  const otherContainer = createMockNode('div');
  const source = createMockNode('section');
  const remount = () => {
    const workersMount = kit.rootsGet('overview-external-workers')?.mount || null;
    const quotaMount = kit.rootsGet('overview-quota')?.mount || null;
    const opts = { preserveSiblings: true, fullWidth: true };
    kit.renderRoot('progress', container, workersMount || quotaMount || null, source, 'p', 'progress', '1', opts);
    kit.renderRoot('overview-external-workers', container, quotaMount || null, source, 'w', 'overview-external-workers', '1', opts);
    kit.renderRoot('overview-quota', container, null, source, 'q', 'overview-quota', '1', opts);
  };
  const kinds = host => host.children.map(n => n.dataset.agyPowertoolsRoot).filter(Boolean);

  try {
    remount();
    const [progress, workers, quota] = container.children;
    assert.equal(workers.className, 'block w-full shrink-0');

    const nativeCard = createMockNode('div');
    const companionCard = createMockNode('div');
    const companionFooter = createMockNode('div');
    container.insertBefore(nativeCard, workers);
    container.insertBefore(companionCard, quota);
    container.insertBefore(companionFooter, null);
    const interleaved = [...container.children];
    const stableInserts = container.insertCount;

    for (let i = 0; i < 4; i++) remount();
    assert.equal(container.insertCount, stableInserts, 'Foreign cards between and after shared-order mounts must cause zero moves');
    assert.deepEqual(container.children, interleaved);

    // Inverted owned order is repaired once, then stays calm.
    container.insertBefore(progress, null);
    remount();
    assert.deepEqual(kinds(container), ['progress', 'overview-external-workers', 'overview-quota']);
    const afterRepair = container.insertCount;
    remount();
    assert.equal(container.insertCount, afterRepair);

    // Contested inversion yields during the 2s cooldown, then retries once the cooldown elapses.
    container.insertBefore(progress, null);
    const contested = container.insertCount;
    for (let i = 0; i < 4; i++) remount();
    assert.equal(container.insertCount, contested, 'Yield while another writer actively reverses the same repair');
    nowRef.value += 2500;
    remount();
    assert.deepEqual(kinds(container), ['progress', 'overview-external-workers', 'overview-quota']);

    // Externally reparented or detached mounts recover immediately.
    otherContainer.insertBefore(quota, null);
    container.insertBefore(workers, null);
    container.insertBefore(companionFooter, null);
    remount();
    assert.equal(workers.nextSibling, companionFooter, 'a foreign anchor cannot reorder or throw in insertBefore');
    assert.deepEqual(kinds(container), ['progress', 'overview-external-workers', 'overview-quota']);
    progress.remove();
    remount();
    assert.deepEqual(kinds(container), ['progress', 'overview-external-workers', 'overview-quota']);

    // Neutral opt-in works for arbitrary plugin kinds without hardcoding kind names in core.
    const neutralHost = createMockNode('div');
    const foreignTail = createMockNode('div');
    kit.renderRoot('custom-a', neutralHost, null, source, 'a', 'custom-card', '1', { preserveSiblings: true });
    neutralHost.insertBefore(foreignTail, null);
    const neutralStable = neutralHost.insertCount;
    kit.renderRoot('custom-a', neutralHost, null, source, 'a', 'custom-card', '1', { preserveSiblings: true });
    assert.equal(neutralHost.insertCount, neutralStable);
    assert.equal(neutralHost.children[1], foreignTail);
  } finally {
    context.__agyPowertools?.dispose?.();
    assert.equal(container.children.filter(n => n.dataset.agyPowertoolsRoot).length, 0);
  }
});

test('legacy overview mounts respect shared content and disposed controllers cannot remount', () => {
  const panel = createMockNode();
  const { context, kit } = createHarness({ beforeBoot(bus, adapter) {
    adapter.dom = { matches: (node, key) => node === panel && key === 'overviewPanel' };
  } });
  const render = () => kit.renderRoot('widget', panel, null, panel, 'content', 'widget');
  render();
  const footer = createMockNode();
  panel.appendChild(footer);
  render();
  assert.equal(panel.children.at(-1), footer);
  context.__agyPowertools.dispose();
  render();
  assert.deepEqual(panel.children, [footer]);
});

test('refresh ignores an empty-conversation reply when confirmed state already exists, while still honoring degraded fallback and later valid updates', async () => {
  let reply = {
    conversationId: 'conv-two-hosts',
    turns: [{ stepIndexStart: 1, stepIndexEnd: 2 }],
    requests: [],
    settings: { contextRing: true },
    contextWindow: { usedTokens: 100 }
  };
  let bgReply = {
    conversationId: 'conv-bg-1',
    turns: [{ stepIndexStart: 1, stepIndexEnd: 1 }],
    requests: []
  };
  let stateReqCount = 0;
  let refreshCount = 0;
  const waiters = [];
  const waitForRefreshCount = target => new Promise(resolve => {
    if (refreshCount >= target) { resolve(); return; }
    waiters.push({ target, resolve });
  });
  const { context, kit } = createHarness({
    pathname: '/c/conv-two-hosts',
    hostHandler(req) {
      if (req.method === 'state') {
        stateReqCount++;
        return req.payload?.conversationId === 'conv-bg-1' ? bgReply : reply;
      }
      if (req.method === 'settings.get') return { enabled: true, contextRing: true };
      return {};
    },
    beforeBoot(bus) {
      bus.onHook('conversation.backgroundIds', 'test-mod', () => ['conv-bg-1', '', 'conv-two-hosts', 'conv-bg-1']);
      bus.onHook('conversation.afterRefresh', 'test-mod', () => {
        refreshCount++;
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (refreshCount >= waiters[i].target) {
            const [{ resolve }] = waiters.splice(i, 1);
            resolve();
          }
        }
      });
    }
  });
  const doRefresh = async () => {
    const next = refreshCount + 1;
    const done = waitForRefreshCount(next);
    await kit.refresh();
    await done;
  };

  try {
    // Boot runs mount() -> refresh() followed by a queued refresh(); let both settle before assertions.
    await waitForRefreshCount(2);
    await new Promise(resolve => queueMicrotask(resolve));
    assert.equal(kit.options().contextRing, true);
    assert.equal(kit.currentState()?.conversationId, 'conv-two-hosts');
    assert.equal(kit.stateForConversation('conv-bg-1')?.conversationId, 'conv-bg-1');

    // A second host that does not own the conversation must not wipe known state or settings.
    const beforeEmpty = stateReqCount;
    reply = { conversationId: '', turns: [], requests: [], settings: { contextRing: false } };
    bgReply = { conversationId: '', turns: [], requests: [] };
    await doRefresh();
    assert.equal(stateReqCount - beforeEmpty, 2, 'query each distinct conversation once');
    assert.equal(kit.options().contextRing, true);
    assert.equal(kit.currentState()?.conversationId, 'conv-two-hosts');
    assert.equal(kit.currentState()?.contextWindow?.usedTokens, 100);
    assert.equal(kit.stateForConversation('conv-bg-1')?.conversationId, 'conv-bg-1');

    // A degraded reply still surfaces transient degraded fallback without clobbering settings.
    const beforeDegraded = stateReqCount;
    reply = { conversationId: '', _degraded: true, turns: [], requests: [], settings: { contextRing: false } };
    await doRefresh();
    assert.ok(stateReqCount >= beforeDegraded + 2, 'degraded refresh must actually query host');
    assert.equal(kit.options().contextRing, true);
    assert.equal(kit.currentState()?.conversationId, 'conv-two-hosts');
    assert.equal(kit.currentState()?._degraded, true);
    await doRefresh();
    assert.equal(kit.currentState()?.contextWindow?.usedTokens, 100, 'a second transient error must retain the last known value');
    reply = bgReply = { conversationId: 'other', settings: { contextRing: false } };
    await doRefresh();
    assert.equal(kit.options().contextRing, true);
    assert.equal(kit.currentState()?.conversationId, 'conv-two-hosts');
    assert.equal(kit.stateForConversation('conv-bg-1')?.conversationId, 'conv-bg-1');

    // Later valid answers still apply normally.
    const beforeValid = stateReqCount;
    reply = {
      conversationId: 'conv-two-hosts',
      turns: [{ stepIndexStart: 1, stepIndexEnd: 3 }],
      requests: [],
      settings: { contextRing: false },
      contextWindow: { usedTokens: 250 }
    };
    await doRefresh();
    assert.ok(stateReqCount >= beforeValid + 2, 'valid refresh must actually query host');
    assert.equal(kit.options().contextRing, false);
    assert.equal(kit.currentState()?._degraded, undefined);
    assert.equal(kit.currentState()?.contextWindow?.usedTokens, 250);
    reply = { conversationId: 'conv-two-hosts', _degraded: true, _transcriptLimit: 1048576, turns: [] };
    await doRefresh();
    assert.equal(kit.currentState()?._transcriptLimit, 1048576);
  } finally {
    context.__agyPowertools?.dispose?.();
  }
});

test('cold start ignores foreign settings and re-sends an unacknowledged remote revision', async t => {
  const sent = [];
  const { context, kit } = createHarness({
    beforeBoot(bus, adapter) {
      adapter.isRemoteControlConversationId = () => true;
      adapter.ensureRemoteTrajectory = () => ({ rev: 5, data: { steps: [] } });
    },
    hostHandler(req) {
      if (req.method !== 'state') return {};
      sent.push(req.payload.remoteTrajectory?.rev);
      return { conversationId: '', settings: { contextRing: false } };
    }
  });
  t.after(() => context.__agyPowertools.dispose());
  await new Promise(setImmediate);
  assert.equal(kit.options().contextRing, true);
  assert.equal(kit.stateForConversation('conv-1'), null);
  assert.deepEqual(sent.slice(0, 2), [5, 5]);
});

test('late prefetch cannot overwrite fresher background data', async t => {
  let navigate, background = [], prefetchId;
  const { context, kit } = createHarness({
    beforeBoot(bus, adapter) {
      adapter.router = () => ({ subscribe(event, fn) { if (event === 'onBeforeNavigate') navigate = fn; } });
      bus.onHook('conversation.backgroundIds', 'test-mod', () => background);
    },
    hostHandler(req) { return { conversationId: req.payload?.conversationId, turns: [], value: 'fresh' }; }
  });
  t.after(() => context.__agyPowertools.dispose());
  await new Promise(setImmediate);
  const host = context.__agyPowertoolsHost;
  context.__agyPowertoolsHost = raw => { prefetchId = JSON.parse(raw).id; };
  navigate({ toLocation: { pathname: '/c/next' } });
  context.__agyPowertoolsHost = host;
  background = ['next'];
  await kit.refresh();
  assert.equal(kit.stateForConversation('next')?.value, 'fresh');
  assert.ok(context.__agyPowertoolsReceive(prefetchId, { conversationId: 'next', turns: [], value: 'old' }));
  await new Promise(setImmediate);
  assert.equal(kit.stateForConversation('next')?.value, 'fresh');
});
