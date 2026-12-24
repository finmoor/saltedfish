import type { JsonObject } from '../src/shared';

// 一个 MCP 会话在一个窗口里最多一个标签组，组是 Agent 工作范围的可见边界：写操作只能落在这里。
// Chrome 是组的事实来源，这里只记组属于哪个会话。记录放 storage.local：扩展重载后还认得出，Chrome 重启后组 ID 失效，读的时候清掉。
// Chrome 会自动保存每个标签组（saved_tab_group，含标题和网址），解散或关掉才删除：所以会话结束一定要解散，标题也只写 Agent 名字。
const KEY = 'agentGroups';
const UNGROUPED = -1;

interface Origin { windowId: number; index: number }
interface GroupRecord {
  groupId: number; windowId: number; owner: string; agentId: string; title: string; startedAt: string;
  // 哪个服务的会话（服务地址）。一个浏览器可以同时连几个服务：每个服务只对账、解散自己的组，别家的组对它就是“别人在用”。没有这一项的是旧版扩展留下的，算主服务的。
  service?: string;
  // 这个会话自己的标签页：它开的、它接管的，和这些页面打开的链接。用户拖进组的不算，要给 Agent 用还是走 claim_tab。
  tabs: number[];
  // 用户原来的标签页被接管时的位置，释放时放回去。Agent 自己开的标签页不在这里。
  origins: Record<string, Origin>;
  // 这些页面打开、却没能移进组的标签页（弹出窗口、固定的、在别的窗口），和按 opener 认定过的：认定一次就记下，之后 Chrome 清掉 opener 也还算。
  opened?: number[];
}
const MAX_OPENED = 200;
// 主服务的地址，和“这个服务的会话还算不算在线”（连着，或刚断开不久），由后台给出。
let primary = '', active: (service: string) => boolean = () => true;
export function setGroupServices(address: string, isActive: (service: string) => boolean) { primary = address; active = isActive; }
const serviceOf = (record: { service?: string }) => record.service ?? primary;
// 没进组的标签页（固定的、用户自己组里的、弹窗）看不出谁在用：记下哪个服务最近接管或写过，一小段时间里别的服务不能插进来写。
// 占用本身在各服务自己那里，扩展看不到；这里只防两台电脑上的 Agent 同时写同一个页面。
const LOOSE_MS = 2 * 60_000;
const loose = new Map<number, { service: string; at: number; owner?: string }>();
function hold(tabId: number, service: string, owner?: string) {
  const before = loose.get(tabId), by = owner ?? (before?.service === service ? before.owner : undefined);
  loose.set(tabId, { service, at: Date.now(), ...(by ? { owner: by } : {}) });
}
function looseHolder(tabId: number, service: string) {
  const entry = loose.get(tabId);
  return entry && entry.service !== service && Date.now() - entry.at < LOOSE_MS && active(entry.service) ? entry.service : undefined;
}
// 页面自己打开的新标签页是哪个标签页打开的（opened-tabs.ts 配上的）。从后台标签页打开时，Chrome 填的 openerTabId 是用户当时看着的标签页，发起方没进组时还会放进那个标签页的组（154、158 实测）：
// 用户可能正看着别的会话的标签页，配上了就不看 Chrome 填的。
const openers = new Map<number, number>();
const openerOf = (tab: { id?: number; openerTabId?: number }) => openers.get(tab.id!) ?? tab.openerTabId;
// 一个标签页只算一个会话的。records 已经去掉了不存在的组。
const holderOf = (records: GroupRecord[], tab: { id?: number; groupId: number }) => records.find(item => item.opened?.includes(tab.id!)) ?? records.find(item => item.groupId === tab.groupId && item.tabs.includes(tab.id!));
// 算在别的服务的会话上，那个服务还在用。自己会话的照用：别人接管过也不算数（对方是旧版服务，或者趁这边断线久了接管的）。
function foreignHolder(records: GroupRecord[], tab: { id?: number; groupId: number }, service: string) {
  const holder = holderOf(records, tab), by = holder && serviceOf(holder);
  if (by === service) return undefined;
  return by !== undefined && active(by) ? by : looseHolder(tab.id!, service);
}
/** 写操作派发前核对：别的服务上的会话正在用这个标签页就返回那个服务的地址，没有就记下是这个服务在写。各服务只知道自己的会话，只有扩展看得全。 */
export async function claimWrite(tabId: number, service: string): Promise<string | undefined> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined), records = await stored();
  // 核对和记下之间不能有 await：两个服务同时来写，只能有一个通过。
  const holder = tab && foreignHolder(records, tab, service);
  if (tab && !holder) hold(tabId, service);
  return holder;
}
const remember = (record: GroupRecord, tabId: number) => { record.opened = [...without(record.opened ?? [], tabId), tabId].slice(-MAX_OPENED); };
const owns = (record: GroupRecord, tabId: number) => record.tabs.includes(tabId) || !!record.opened?.includes(tabId);
// 接管了就只算这个会话的，不然原来打开它的会话回来后还当成自己的。
function disown(records: GroupRecord[], keep: GroupRecord, tabId: number) {
  for (const item of records) if (item !== keep && owns(item, tabId)) { item.tabs = without(item.tabs, tabId); if (item.opened) item.opened = without(item.opened, tabId); delete item.origins[tabId]; }
}
// 用户从组里拖走的标签页，算收回：Agent 不能写也不能再接管，拖回来就恢复。不放在组记录里：最后一个标签页被拖走时组就没了，收回不能跟着没。
const RETURNED = 'agentReturned';
type Returned = Record<string, number[]>;

// 并行的 new_tab 不能各建一个组。标签页事件也排进来，才能排在触发它的操作之后，分得清是这里做的还是用户做的。
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}
// 用户正在拖标签页时 Chrome 拒绝编辑，松手就好，等一下再试。
async function whenEditable<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (attempt >= 20 || !/cannot be edited/i.test(String(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

async function load() {
  const stored = (await chrome.storage.local.get(KEY))[KEY];
  return Array.isArray(stored) ? stored as GroupRecord[] : [];
}
const save = (records: GroupRecord[]) => chrome.storage.local.set({ [KEY]: records });
async function loadReturned() {
  const stored = (await chrome.storage.local.get(RETURNED))[RETURNED];
  return (stored && typeof stored === 'object' ? stored : {}) as Returned;
}
// 会话结束（不是用户点“结束并释放”）时记下它的标签页：同一个 Agent 的客户端断线重连后换了会话，写这些标签页时服务可以直接接回，不用逐个 claim_tab。
// 放 storage.session：浏览器重启后标签页 ID 会重用，记录跟着清掉；扩展重载也清掉，最多是退回手动接管。
const ENDED = 'agentEnded', ENDED_MS = 24 * 60 * 60 * 1000;
interface EndedTab { tabId: number; origin: string; claimed: boolean }
interface Ended { owner: string; agentId: string; title: string; endedAt: number; tabs: EndedTab[]; service?: string }
const originOf = (url?: string) => { try { return new URL(url || '').origin; } catch { return ''; } };
async function loadEnded() {
  const stored = (await chrome.storage.session.get(ENDED).catch(() => ({} as Record<string, unknown>)))[ENDED];
  return (Array.isArray(stored) ? stored as Ended[] : []).filter(item => Date.now() - item.endedAt < ENDED_MS);
}
const saveEnded = (ended: Ended[]) => chrome.storage.session.set({ [ENDED]: ended.filter(item => item.tabs.length).slice(-32) }).catch(() => {});
async function forgetEnded(tabIds: number[]) {
  const ended = await loadEnded(), before = JSON.stringify(ended);
  for (const item of ended) item.tabs = item.tabs.filter(tab => !tabIds.includes(tab.tabId));
  if (JSON.stringify(ended) !== before) await saveEnded(ended);
}
// 崩溃的会话没有机会清理，留个上限。
const saveReturned = (returned: Returned) => chrome.storage.local.set({ [RETURNED]: Object.fromEntries(Object.entries(returned).filter(([, tabs]) => tabs.length).slice(-64)) });
async function alive(records: GroupRecord[]) {
  const kept: GroupRecord[] = [];
  for (const record of records) {
    const group = await chrome.tabGroups.get(record.groupId).catch(() => undefined);
    if (group) kept.push({ ...record, windowId: group.windowId });
  }
  return kept;
}
const stored = async () => alive(await load());
const without = (ids: number[], tabId: number) => ids.filter(id => id !== tabId);

// 只在标签页没换窗口时放回去：用户把它拖走了就不再管。
async function restore(tabId: number, origin: Origin | undefined) {
  if (!origin) return;
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab && tab.windowId === origin.windowId) await whenEditable(() => chrome.tabs.move(tabId, { index: origin.index })).catch(() => {});
}

interface JoinInput { tabId: number; owner: string; agentId: string; title: string; color: string; claimed: boolean; service: string }
async function createGroup(input: JoinInput, windowId: number): Promise<GroupRecord> {
  const groupId = await whenEditable(() => chrome.tabs.group({ tabIds: [input.tabId], createProperties: { windowId } }));
  await whenEditable(() => chrome.tabGroups.update(groupId, { title: input.title, color: input.color as `${chrome.tabGroups.Color}` }));
  return { groupId, windowId, owner: input.owner, agentId: input.agentId, title: input.title, startedAt: new Date().toISOString(), service: input.service, tabs: [], origins: {} };
}
const HELD_ELSEWHERE = '正由另一台电脑上的 Agent 使用';
function join(input: JoinInput) {
  return serial(async () => {
    const records = await stored(), tab = await chrome.tabs.get(input.tabId), windowType = (await chrome.windows.get(tab.windowId)).type;
    // 排队期间这个服务被断开了：不能再建组，没人对账会一直留着。
    if (!active(input.service)) return { grouped: false, reason: 'unreachable' };
    // 核对到接管之间被另一台抢先了。reason 给不认 elsewhere 的旧版服务看。
    const elsewhere = foreignHolder(records, tab, input.service);
    if (elsewhere) return { grouped: false, reason: HELD_ELSEWHERE, elsewhere };
    const mine = records.find(record => record.owner === input.owner && record.windowId === tab.windowId);
    if (mine && tab.groupId === mine.groupId) {
      mine.tabs = [...without(mine.tabs, input.tabId), input.tabId]; disown(records, mine, input.tabId);
      await save(records);
      return { grouped: true, groupId: mine.groupId, title: mine.title };
    }
    // 固定的标签页和用户自己组里的标签页不动，免得打乱用户的整理。弹窗移进组窗口就没了，OAuth 这类流程会断。
    const fixed = tab.pinned ? 'pinned' : tab.groupId !== UNGROUPED ? 'other_group' : windowType !== 'normal' ? 'popup' : undefined;
    // 接管了却进不了组：先占上，写第一下之前别的电脑也接管不走。
    if (fixed) { if (input.claimed) hold(input.tabId, input.service, input.owner); return { grouped: false, reason: fixed }; }
    const origin = { windowId: tab.windowId, index: tab.index }, record = mine ?? await createGroup(input, tab.windowId);
    if (mine) await whenEditable(() => chrome.tabs.group({ tabIds: [input.tabId], groupId: mine.groupId }));
    else records.push(record);
    record.tabs.push(input.tabId); disown(records, record, input.tabId);
    if (input.claimed) record.origins[input.tabId] = origin;
    await save(records);
    await forgetEnded([input.tabId]);
    return { grouped: true, groupId: record.groupId, title: record.title };
  });
}

function leave(tabId: number, owner: string) {
  return serial(async () => {
    const records = await stored(), record = records.find(item => item.owner === owner && item.origins[tabId]);
    if (!record) return { left: false };
    const origin = record.origins[tabId], tab = await chrome.tabs.get(tabId).catch(() => undefined);
    delete record.origins[tabId];
    record.tabs = without(record.tabs, tabId);
    if (tab?.groupId === record.groupId) await whenEditable(() => chrome.tabs.ungroup(tabId));
    await restore(tabId, origin);
    await save(records);
    return { left: true };
  });
}

interface Dissolved { owner: string; tabIds: number[] }
/** owner：会话结束；groupId：用户点“结束并释放”；service：用户断开了这个服务，它的组全部解散。 */
export function dissolveGroups(match: { owner?: string; groupId?: number; service?: string }) {
  const matches = (item: GroupRecord) => match.service !== undefined ? serviceOf(item) === match.service : item.owner === match.owner || item.groupId === match.groupId;
  return serial(async () => {
    const records = await stored(), ended: Dissolved[] = [], remembered = await loadEnded();
    for (const [tabId, entry] of loose) if (entry.service === match.service || match.owner !== undefined && entry.owner === match.owner) loose.delete(tabId);
    for (const record of records.filter(matches)) {
      const tabIds = (await chrome.tabs.query({ groupId: record.groupId })).flatMap(tab => tab.id === undefined ? [] : [tab.id]);
      // 用户点“结束并释放”是收回，不记。
      if (match.owner) {
        const tabs: EndedTab[] = [];
        for (const tabId of record.tabs) { const tab = await chrome.tabs.get(tabId).catch(() => undefined); if (tab) tabs.push({ tabId, origin: originOf(tab.url || tab.pendingUrl), claimed: !!record.origins[tabId] }); }
        if (tabs.length) remembered.push({ owner: record.owner, agentId: record.agentId, title: record.title, endedAt: Date.now(), tabs, service: serviceOf(record) });
      }
      if (tabIds.length) await whenEditable(() => chrome.tabs.ungroup(tabIds as [number, ...number[]]));
      for (const tabId of [...tabIds, ...record.opened ?? []]) loose.delete(tabId);
      for (const [tabId, origin] of Object.entries(record.origins).sort((a, b) => a[1].index - b[1].index)) await restore(Number(tabId), origin);
      ended.push({ owner: record.owner, tabIds });
    }
    await save(records.filter(item => !matches(item)));
    if (match.owner) { const returned = await loadReturned(); delete returned[match.owner]; await saveReturned(returned); await saveEnded(remembered); }
    else await forgetEnded(ended.flatMap(item => item.tabIds));
    return ended;
  });
}

/** 主服务换了地址：多半是同一个服务换了 IP 或改用 HTTPS，它的组跟着改到新地址，会话接着用。真换成别的服务也不要紧：新服务对账时不认识这些会话，两轮后解散。 */
export function moveService(from: string, to: string) {
  return serial(async () => {
    const records = await load(), ended = await loadEnded();
    for (const item of [...records, ...ended]) if (serviceOf(item) === from) item.service = to;
    for (const entry of loose.values()) if (entry.service === from) entry.service = to;
    await save(records); await saveEnded(ended);
  });
}

// 只列这个服务自己的组：服务拿这份对账，不认识的会话连续两轮不在线就解散，别的服务的组不能混进来。
function list(service: string) {
  return serial(async () => {
    const records = await stored(), tabs = await chrome.tabs.query({});
    await save(records);
    return Promise.all(records.filter(record => serviceOf(record) === service).map(async record => {
      const members = tabs.filter(tab => tab.groupId === record.groupId), ids = new Set(members.map(tab => tab.id));
      const group = await chrome.tabGroups.get(record.groupId).catch(() => undefined);
      // 弹窗进不了组，按打开它的标签页算到这个组：OAuth 窗口也是这次工作的一部分。
      const popups = tabs.filter(tab => {
        if (ids.has(tab.id)) return false;
        const holder = holderOf(records, tab), opener = openerOf(tab);
        return holder ? holder === record : tab.groupId === UNGROUPED && opener !== undefined && ids.has(opener);
      });
      const view = (tab: chrome.tabs.Tab, popup: boolean) => ({ tabId: tab.id, title: tab.title || '', active: tab.active, ...(popup ? { popup: true } : {}) });
      return { groupId: record.groupId, windowId: record.windowId, owner: record.owner, agentId: record.agentId, title: record.title, startedAt: record.startedAt, color: group?.color, tabs: [...members.map(tab => view(tab, false)), ...popups.map(tab => view(tab, true))] };
    }));
  });
}

function windowOf(owner: string) {
  return serial(async () => {
    const record = (await stored()).find(item => item.owner === owner);
    return record ? { windowId: record.windowId } : {};
  });
}

// 写操作之前核对。弹窗和组里页面打开的链接算打开它的会话的，OAuth 这类流程中途不用接管。
function check(tabId: number, owner: string, service: string) {
  return serial(async () => {
    const records = await stored(), tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return { missing: true };
    const mine = records.filter(item => item.owner === owner), opener = openerOf(tab);
    const recorded = mine.some(item => item.groupId === tab.groupId && item.tabs.includes(tabId) || !!item.opened?.includes(tabId));
    // 别的服务上的会话在用：服务不认识那个会话，靠 elsewhere 知道它还在线。
    const elsewhere = recorded ? undefined : foreignHolder(records, tab, service);
    // 已经算别的会话的不再按 opener 认。配不上时（几个页面同时开新标签页）只能看 Chrome 填的，放在别的会话的组里也不算。
    const taken = !!elsewhere || !!holderOf(records, tab) || !openers.has(tabId) && records.some(item => item.owner !== owner && item.groupId === tab.groupId);
    const byOpener = recorded || taken || opener === undefined ? undefined : mine.find(item => owns(item, opener));
    // 发起方是这个会话接管来、没进组的（固定的、用户自己组里的）。
    const byClaimed = !recorded && !taken && !byOpener && opener !== undefined && loose.get(opener)?.owner === owner;
    const member = recorded || !!byOpener || byClaimed;
    // 按 opener 认出来的记下来：Chrome 之后可能清掉 opener（用户切换标签页时），记下来就不再依赖它。
    if (byOpener) { remember(byOpener, tabId); await save(records); } else if (byClaimed) hold(tabId, service, owner);
    const holder = records.find(item => item.owner !== owner && item.groupId === tab.groupId && item.tabs.includes(tabId))?.owner;
    // 原来属于哪个已经结束的会话：服务据此决定能不能直接接回，或在报错里写明。别的服务的不给 agentId：两边的 Agent 编号各管各的，对上了也不是同一个，不能自动接回。
    const ended = member || holder ? undefined : (await loadEnded()).findLast(item => item.tabs.some(entry => entry.tabId === tabId));
    const entry = ended?.tabs.find(item => item.tabId === tabId);
    return {
      member, takenBack: (await loadReturned())[owner]?.includes(tabId) === true, holder, ...(elsewhere ? { elsewhere } : {}),
      ...(ended && entry ? { former: { owner: ended.owner, agentId: (ended.service ?? primary) === service ? ended.agentId : '', title: ended.title, endedAt: new Date(ended.endedAt).toISOString(), sameOrigin: entry.origin !== '' && entry.origin === originOf(tab.url || tab.pendingUrl), claimed: entry.claimed, ungrouped: tab.groupId === UNGROUPED, pinned: tab.pinned } } : {}),
    };
  });
}

// 接管释放和解散都在各自的步骤里先从记录去掉标签页，排到这里时已经找不到了；还找得到的就是用户拖走的。
function groupChanged(tabId: number, groupId: number, released: (owner: string, tabIds: number[]) => void) {
  return serial(async () => {
    const records = await load(), returned = await loadReturned(), left = records.find(item => item.groupId !== groupId && item.tabs.includes(tabId)), entered = records.find(item => item.groupId === groupId);
    if (left) {
      left.tabs = without(left.tabs, tabId);
      returned[left.owner] = [...without(returned[left.owner] ?? [], tabId), tabId];
      delete left.origins[tabId]; loose.delete(tabId);
      released(left.owner, [tabId]);
    }
    if (entered) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined), opener = tab && openerOf(tab);
      if (returned[entered.owner]?.includes(tabId) || opener !== undefined && entered.tabs.includes(opener)) entered.tabs = [...without(entered.tabs, tabId), tabId];
      returned[entered.owner] = without(returned[entered.owner] ?? [], tabId);
    }
    if (left || entered) { await save(records); await saveReturned(returned); }
  });
}
// 本会话标签页里的页面打开的新标签页（按 Page.windowOpen 配上的，opened-tabs.ts）：直接算这个会话的。
// 同窗口的普通标签页移进组，Chrome 照错的 opener 放进了用户的组、别的会话的组也移过来；弹出窗口、固定的不移，只记在 opened 里。
export function adoptOpened(tabId: number, opener: number) {
  openers.set(tabId, opener);
  return serial(async () => {
    const records = await stored(), record = records.find(item => owns(item, opener));
    if (!record || owns(record, tabId)) return { adopted: false };
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return { adopted: false };
    const movable = !tab.pinned && tab.windowId === record.windowId && (await chrome.windows.get(tab.windowId).catch(() => undefined))?.type === 'normal';
    const grouped = tab.groupId === record.groupId || movable && await whenEditable(() => chrome.tabs.group({ tabIds: [tabId], groupId: record.groupId })).then(() => true, () => false);
    if (grouped) record.tabs = [...without(record.tabs, tabId), tabId]; else remember(record, tabId);
    await save(records);
    return { adopted: true, grouped };
  });
}

export function attachGroupEvents(released: (owner: string, tabIds: number[]) => void) {
  chrome.tabs.onRemoved.addListener(tabId => { loose.delete(tabId); openers.delete(tabId); });
  chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.groupId !== undefined) void groupChanged(tabId, change.groupId, released).catch(() => {}); });
}

export async function showGroup(groupId: number) {
  const tabs = await chrome.tabs.query({ groupId }), target = tabs.find(tab => tab.active) ?? tabs[0];
  if (target?.id === undefined) return { shown: false };
  await chrome.tabs.update(target.id, { active: true });
  await chrome.windows.update(target.windowId, { focused: true });
  return { shown: true };
}

export async function groupCommand(operation: string, args: JsonObject, service = primary) {
  if (operation === 'group.join') return join({ tabId: Number(args.tabId), owner: String(args.owner), agentId: String(args.agentId), title: String(args.title), color: String(args.color), claimed: args.claimed === true, service });
  if (operation === 'group.leave') { if (loose.get(Number(args.tabId))?.service === service) loose.delete(Number(args.tabId)); return leave(Number(args.tabId), String(args.owner)); }
  if (operation === 'group.dissolve') return dissolveGroups(typeof args.groupId === 'number' ? { groupId: args.groupId } : { owner: String(args.owner) });
  if (operation === 'group.list') return list(service);
  if (operation === 'group.window') return windowOf(String(args.owner));
  if (operation === 'group.check') return check(Number(args.tabId), String(args.owner), service);
  if (operation === 'group.show') return showGroup(Number(args.groupId));
  throw new Error(`未知的标签组操作：${operation}`);
}
