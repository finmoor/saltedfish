import vm from 'node:vm';
import { WebSocket as WsClient } from 'ws';

// 假的 Chrome：标签页、标签组、窗口和存储按真 Chrome 的规则动（组空了就没了，进出组、关标签页都发事件），调试命令用 vm 算表达式。
// 给要跑真实扩展后台、又不值得开真浏览器的单元测试用；真 Chrome 才有的行为在 *.integration.ts 里测。
type Listener = (...args: any[]) => void;
class ChromeEvent {
  private listeners = new Set<Listener>();
  addListener = (listener: Listener) => { this.listeners.add(listener); };
  removeListener = (listener: Listener) => { this.listeners.delete(listener); };
  emit(...args: unknown[]) { for (const listener of [...this.listeners]) listener(...args); }
}
export interface FakeTab { id: number; windowId: number; index: number; active: boolean; pinned: boolean; groupId: number; title: string; url: string; status: string; openerTabId?: number }
interface FakeGroup { id: number; windowId: number; title: string; color: string }

const EXTENSION_ID = 'e'.repeat(32);

export function fakeChrome(manifestVersion = '0.0.1') {
  let nextTab = 1, nextGroup = 1;
  const tabs = new Map<number, FakeTab>(), groups = new Map<number, FakeGroup>(), windows = new Map([[1, 'normal'], [2, 'popup']]);
  const local: Record<string, unknown> = {}, session: Record<string, unknown> = {};
  // attached 是本扩展连着调试的标签页，foreign 是 DevTools、别的扩展连着的：getTargets 分不出是谁的，本扩展只断得开自己的。
  const attached = new Set<number>(), foreign = new Set<number>(), commands: { tabId: number; method: string; params: any }[] = [];
  /** 自己的命令处理：返回 undefined 就走默认。用来做“一直不返回的脚本”这类。 */
  const hooks: { command?: (tabId: number, method: string, params: any) => unknown } = {};
  const on = {
    message: new ChromeEvent(), alarm: new ChromeEvent(), detach: new ChromeEvent(), debug: new ChromeEvent(),
    removed: new ChromeEvent(), created: new ChromeEvent(), updated: new ChromeEvent(), activated: new ChromeEvent(),
  };
  const need = (id: number) => { const tab = tabs.get(id); if (!tab) throw new Error(`No tab with id: ${id}.`); return tab; };
  const ids = (value: number | number[]) => Array.isArray(value) ? value : [value];
  const reindex = (windowId: number) => [...tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index).forEach((tab, index) => { tab.index = index; });
  function regroup(tab: FakeTab, groupId: number) {
    if (tab.groupId === groupId) return;
    const before = tab.groupId; tab.groupId = groupId;
    if (![...tabs.values()].some(item => item.groupId === before)) groups.delete(before);
    on.updated.emit(tab.id, { groupId }, { ...tab });
  }
  const area = (store: Record<string, unknown>) => ({
    get: async (keys?: string | string[] | null) => structuredClone(keys === undefined || keys === null ? store : Object.fromEntries(ids(keys as never).map(String).filter(key => key in store).map(key => [key, store[key]]))),
    set: async (value: Record<string, unknown>) => { Object.assign(store, structuredClone(value)); },
    remove: async (keys: string | string[]) => { for (const key of ids(keys as never)) delete store[String(key)]; },
  });
  const chrome = {
    runtime: { id: EXTENSION_ID, getURL: (file: string) => `chrome-extension://${EXTENSION_ID}/${file.replace(/^\//, '')}`, getManifest: () => ({ version: manifestVersion, version_name: manifestVersion }), onMessage: on.message, onStartup: new ChromeEvent(), onInstalled: new ChromeEvent(), reload() {} },
    storage: { local: area(local), session: area(session) },
    alarms: { create: async () => {}, onAlarm: on.alarm },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    downloads: { onChanged: new ChromeEvent(), onCreated: new ChromeEvent(), search: async () => [] },
    debugger: {
      onDetach: on.detach, onEvent: on.debug,
      async attach({ tabId }: { tabId: number }) { need(tabId); if (attached.has(tabId)) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`); attached.add(tabId); },
      // 程序自己断开，Chrome 也报 canceled_by_user，事件晚于返回。
      async detach({ tabId }: { tabId: number }) { if (!attached.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`); setTimeout(() => on.detach.emit({ tabId }, 'canceled_by_user'), 5); },
      getTargets: async () => [...tabs.values()].map(tab => ({ id: String(tab.id), type: 'page', title: tab.title, url: tab.url, tabId: tab.id, attached: attached.has(tab.id) || foreign.has(tab.id) })),
      async sendCommand({ tabId }: { tabId: number }, method: string, params: any = {}) {
        commands.push({ tabId, method, params });
        const own = hooks.command?.(tabId, method, params); if (own !== undefined) return own;
        if (method !== 'Runtime.evaluate') return {};
        try { return { result: { value: vm.runInNewContext(params.expression, { location: { origin: new URL(need(tabId).url).origin }, document: { title: need(tabId).title } }) } }; }
        catch (thrown) { return { exceptionDetails: { text: 'Uncaught', exception: { type: 'string', value: thrown, description: String(thrown) } } }; }
      },
    },
    tabs: {
      onRemoved: on.removed, onCreated: on.created, onUpdated: on.updated, onActivated: on.activated,
      get: async (id: number) => ({ ...need(id) }),
      async query(filter: Partial<FakeTab> = {}) { return [...tabs.values()].filter(tab => Object.entries(filter).every(([key, value]) => tab[key as keyof FakeTab] === value)).sort((a, b) => a.windowId - b.windowId || a.index - b.index).map(tab => ({ ...tab })); },
      async create({ url = 'about:blank', windowId = 1, active = true, openerTabId }: { url?: string; windowId?: number; active?: boolean; openerTabId?: number }) {
        const tab: FakeTab = { id: nextTab++, windowId, index: tabs.size, active, pinned: false, groupId: -1, title: url, url, status: 'complete', ...(openerTabId !== undefined ? { openerTabId } : {}) };
        tabs.set(tab.id, tab); reindex(windowId); on.created.emit({ ...tab }); return { ...tab };
      },
      async update(id: number, change: Partial<FakeTab>) { const tab = need(id); Object.assign(tab, change); on.updated.emit(id, change, { ...tab }); return { ...tab }; },
      async move(id: number, { index }: { index: number }) { const tab = need(id); for (const item of tabs.values()) if (item.windowId === tab.windowId && item !== tab && item.index >= index) item.index++; tab.index = index; reindex(tab.windowId); return { ...tab }; },
      async remove(id: number | number[]) { for (const tabId of ids(id)) { const tab = need(tabId); regroup(tab, -1); tabs.delete(tabId); attached.delete(tabId); reindex(tab.windowId); on.removed.emit(tabId, { windowId: tab.windowId, isWindowClosing: false }); } },
      async group({ tabIds, groupId, createProperties }: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) {
        const id = groupId ?? nextGroup++;
        if (groupId === undefined) groups.set(id, { id, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey' }); else if (!groups.has(id)) throw new Error(`No group with id: ${id}.`);
        for (const tabId of ids(tabIds)) regroup(need(tabId), id);
        return id;
      },
      async ungroup(tabIds: number | number[]) { for (const tabId of ids(tabIds)) regroup(need(tabId), -1); },
    },
    tabGroups: {
      onUpdated: new ChromeEvent(), onRemoved: new ChromeEvent(),
      async get(id: number) { const group = groups.get(id); if (!group) throw new Error(`No group with id: ${id}.`); return { ...group }; },
      async query() { return [...groups.values()].map(group => ({ ...group })); },
      async update(id: number, change: Partial<FakeGroup>) { const group = groups.get(id); if (!group) throw new Error(`No group with id: ${id}.`); Object.assign(group, change); return { ...group }; },
    },
    windows: { get: async (id: number) => ({ id, type: windows.get(id) ?? 'normal', state: 'normal', focused: true }), getAll: async () => [...windows].map(([id, type]) => ({ id, type, state: 'normal', focused: id === 1 })), update: async () => ({}) },
  };
  /**
   * 后台标签页里的页面打开新标签页（发起方要连着调试），用户正看着 front。真 Chrome（154、158 实测）：openerTabId 填的是 front；发起方在组里就进它的组，不在就进 front 的组，都不发换组事件。
   * groupId 换成别的，模拟放得不一样的版本；others 是同时也在开新标签页的页面，这时分不清是谁开的。
   */
  function openFromPage(opener: number, url: string, front: number, { groupId = need(opener).groupId < 0 ? need(front).groupId : need(opener).groupId, pinned = false, others = [] as number[] } = {}) {
    const { windowId } = need(opener), tab: FakeTab = { id: nextTab++, windowId, index: tabs.size, active: false, pinned, groupId, title: url, url, status: 'complete', openerTabId: front };
    for (const tabId of [opener, ...others]) on.debug.emit({ tabId }, 'Page.windowOpen', { url });
    tabs.set(tab.id, tab); reindex(windowId); on.created.emit({ ...tab }); return tab.id;
  }
  /** 扩展设置页发给后台的消息。 */
  const message = (value: Record<string, unknown>) => new Promise<any>(resolve => on.message.emit(value, { id: EXTENSION_ID }, resolve));
  /** 浏览器的 WebSocket：ws 客户端补上扩展会带的 Origin。 */
  const sockets: WsClient[] = [];
  class ExtensionSocket extends WsClient { constructor(url: string) { super(url, { origin: `chrome-extension://${EXTENSION_ID}` }); sockets.push(this); } }
  return { chrome, WebSocket: ExtensionSocket, sockets, tabs, groups, local, session, attached, foreign, commands, hooks, on, message, openFromPage };
}

/** 真实扩展后台依赖打包时生成的页面运行时；测试里给它一个空的。要在 import 后台之前调用。 */
export async function stubPageRuntime() {
  const { register } = await import('node:module');
  register('data:text/javascript;base64,' + Buffer.from(`
export async function resolve(specifier, context, nextResolve) { if (specifier === 'virtual:page-runtime') return { url: 'virtual:page-runtime', shortCircuit: true }; return nextResolve(specifier, context); }
export async function load(url, context, nextLoad) { if (url === 'virtual:page-runtime') return { format: 'module', source: 'export default "";', shortCircuit: true }; return nextLoad(url, context); }
`).toString('base64'));
}
