import { execute, beginCommand, detachAll, detachTabs, attachEvents, isTabBusy, hasActiveOperations, cancelOperations, setAdminOrigins, setCursorShown, setHumanInput, sweepUploadDownloads } from './executor';
import { BrowserError, errorInfo, adminOrigins, extensionCapabilities, hideAdminTab, NOT_DISPATCHED, type JsonObject, type WireCommand } from '../src/shared';
import { STORE_BUILD } from './build-target';
import { extensionUpdateProof, newNonce, sameProof } from './bridge-auth';
import {loopbackAddress,serviceAddress} from '../src/service-address';
import {isNewerVersion} from '../ui/extension-version.js';
import {VERSION} from '../src/version';
import {parseBrowserConnection,type BrowserConnection} from '../src/browser-connection';
import {settingsTarget} from '../ui/desktop-link.js';
import {FILE_CHUNK_BYTES} from '../src/file-limits';
import {migratedConnection,type ConnectionSettings,type PauseReason,type ServiceConnection} from './connection-migration';
import {reachable} from './service-probe';
import {attachGroupEvents,claimWrite,dissolveGroups,groupCommand,moveService,setGroupServices,showGroup} from './tab-groups';
import {ServiceLink,recognizes,type LinkCall,type LinkStatus} from './service-link';

type Settings=ConnectionSettings;
const address=(config:Settings)=>serviceAddress(config.serviceUrl||`http://127.0.0.1:${config.port}`);
const PAIRING_KEY = /^[a-f0-9]{64}$/;
// 一个浏览器可以同时连几个服务：本机一个，别的电脑（服务器、开发机）各一个，几边的 Agent 一起用它。
// 主服务是最先配对的那个，字段直接放在设置里（旧版扩展也认）；其余的放 others。两种连接走同一套代码。
const MAX_SERVICES = 8;
const connections = (config: Settings): ServiceConnection[] => [
  { serviceUrl: address(config), token: config.token, ...(config.pairingId ? { pairingId: config.pairingId } : {}), ...(config.managerToken ? { managerToken: config.managerToken } : {}), ...(config.machine ? { machine: config.machine } : {}) },
  ...(config.others ?? []),
];
const links = new Map<string, ServiceLink>();
let retry: ReturnType<typeof setTimeout> | undefined;
const instanceId = crypto.randomUUID();
// 没有连接时的状态：刚启动、暂停、还没配对。有连接时看各条连接自己的。
let idle: LinkStatus | undefined = { state: 'starting', message: '' };
const statusOf = (config: Settings): LinkStatus => idle ?? links.get(address(config))?.status ?? { state: 'starting', message: '' };
const activities = new Map<string, { operation: string; tabId?: number; startedAt: string; service: string }>();
// 哪些服务碰过这个标签页、最近一次什么时候：网络、控制台、弹窗这类页面里的事件只发给它们，不相干的电脑收不到。
const tabUsers = new Map<number, Map<string, number>>();
// 会话断线两分钟内还算在用它的标签页：连接闪断、服务重启时别的电脑不能趁机接管。
const GROUP_GRACE_MS = 2 * 60_000;
const inUse = (service: string) => { const link = links.get(service); return !!link && (link.ready || Date.now() - link.lostAt < GROUP_GRACE_MS); };
/** 给人看的服务名：服务报的机器名，没有就用地址；两台重名（克隆出来的虚拟机常这样）时带上地址。 */
function serviceName(config: Settings, service: string) {
  const all = connections(config), machine = (address: string) => links.get(address)?.service.machine ?? all.find(item => item.serviceUrl === address)?.machine, name = machine(service), where = new URL(service).host;
  return !name ? where : all.some(item => item.serviceUrl !== service && machine(item.serviceUrl) === name) ? `${name} · ${where}` : name;
}
// 带的扩展最新的那个服务：一键更新从它那里拿。
function newestRelease() {
  let best: { link: ServiceLink; version: string; versionName: string } | undefined;
  for (const link of links.values()) { const release = link.ready ? link.service.extensionRelease : undefined; if (release && (!best || isNewerVersion(release.version, best.version))) best = { link, ...release }; }
  return best;
}
async function updateActivity() {
  const config = await settings(), release = newestRelease(), updateReady = !STORE_BUILD && !!release && isNewerVersion(release.version, chrome.runtime.getManifest().version);
  const online = [...links.values()].filter(link => link.ready).length, status = statusOf(config);
  await chrome.action.setBadgeText({ text: !config.enabled ? 'OFF' : activities.size ? String(activities.size) : updateReady ? 'NEW' : online ? 'ON' : '' });
  // 角标：蓝是连着，橙是 Agent 正在操作（和弹窗、管理页同一套颜色）
  await chrome.action.setBadgeBackgroundColor({ color: activities.size ? '#c24100' : '#1d2fe0' });
  await chrome.action.setTitle({ title: `${config.label} · ${activities.size ? `${activities.size} 个操作进行中` : updateReady ? `有新版本 ${release.versionName}，点开更新` : links.size > 1 ? `已连接 ${online}/${links.size} 个服务` : status.message || status.state}` });
}
// 重载会关掉设置页，换一个新标签告诉用户更新好了。
async function announceUpdate() {
  const { selfUpdate } = await chrome.storage.local.get('selfUpdate');
  if (!selfUpdate) return;
  await chrome.storage.local.remove('selfUpdate');
  await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#updated') });
}
// Chrome 有时沿用旧的后台脚本：共用的扩展文件夹在这个配置关着时被另一个配置更新过，再打开时 manifest 是新的、
// 跑的还是存下的旧代码，重启也不换。manifest 比代码新就重载一次，Chrome 会从文件夹重新注册；
// 同一对版本只试一次，还不行就照常连上，握手带的 codeVersion 让管理页提示用户手动重新加载。
async function reloadIfStale() {
  const manifest = chrome.runtime.getManifest().version;
  if (!isNewerVersion(manifest, VERSION)) return false;
  const attempt = `${manifest}<${VERSION}`, { staleReload } = await chrome.storage.local.get('staleReload');
  if (staleReload === attempt) return false;
  await chrome.storage.local.set({ staleReload: attempt });
  chrome.runtime.reload(); return true;
}
const reloading = reloadIfStale().catch(() => false);

let settingsPromise: Promise<Settings> | undefined;
// 光标和“像真人一样操作”两个开关都默认开，执行器按设置切换，不用断开重连。
function applyDisplay(config: Settings) { setCursorShown(config.showCursor !== false); setHumanInput(config.humanInput !== false); }
let settingsUpdates: Promise<unknown> = Promise.resolve();
function settings(): Promise<Settings> {
  settingsPromise ||= loadSettings().then(config => { applyDisplay(config); return config; });
  return settingsPromise;
}
function changeSettings(change: (config: Settings) => void): Promise<Settings> {
  const update = settingsUpdates.then(async () => {
    const config = { ...await settings() };
    change(config);
    await chrome.storage.local.set({ settings: config });
    settingsPromise = Promise.resolve(config); applyDisplay(config);
    return config;
  });
  settingsUpdates = update.then(() => undefined, () => undefined);
  return update;
}
const defaultLabel = (profileId: string) => `Chrome ${profileId.slice(0, 6)}`;
async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(['settings']);
  const defaults = await fetch(chrome.runtime.getURL('pairing.json')).then(response => response.json()).catch(() => ({ port: 17422, token: '' }));
  if(stored.settings){
    const current=stored.settings as Settings,next=await migratedConnection(current,defaults.migration);
    if(next){await chrome.storage.local.set({settings:next,connectionBeforeMigration:{migrationId:next.migrationId,settings:current}});return next;}
    return current;
  }
  const profileId = crypto.randomUUID();
  const value: Settings = {port:Number.isInteger(defaults.port)&&defaults.port>=1024&&defaults.port<=65535?defaults.port:17422,token:typeof defaults.token==='string'&&PAIRING_KEY.test(defaults.token)?defaults.token:'',...(typeof defaults.serviceUrl==='string'?{serviceUrl:serviceAddress(defaults.serviceUrl)}:{}),...(typeof defaults.pairingId==='string'?{pairingId:defaults.pairingId}:{}),...(typeof defaults.managerToken==='string'&&PAIRING_KEY.test(defaults.managerToken)?{managerToken:defaults.managerToken}:{}), profileId, label: defaultLabel(profileId), enabled: true };
  await chrome.storage.local.set({ settings: value });
  return value;
}

// 标签页开关、下载、暂停这些每个服务都要知道；页面里的事件只发给碰过这个标签页的服务。
// 命令结束也都发：命令关掉了自己的标签页时，已经查不到谁在用；不是自己的命令，服务不理会。
const SHARED_EVENT = /^(tabs\.|downloads\.|group\.|bridge\.(userPaused|paused|renamed|commandFinished)$)/;
// 每个服务的管理页来源。管理页的地址可能带着一次性登录码：标签页事件发给别的服务之前去掉，自己的由那个服务按授权过滤。
const adminPages = new Map<string, string[]>();
let guardedOrigins: string[] = [];
const otherAdminPages = (service: string) => guardedOrigins.filter(origin => !adminPages.get(service)?.includes(origin));
function emit(method: string, params: JsonObject, tabId?: number) {
  const everyone = tabId === undefined || links.size === 1 || SHARED_EVENT.test(method), users = everyone ? undefined : tabUsers.get(tabId);
  for (const link of links.values()) if (everyone || users?.has(link.address)) link.event(method, method.startsWith('tabs.') ? hideAdminTab(params, otherAdminPages(link.address)) : params, tabId);
  if (method === 'tabs.removed' && tabId !== undefined) tabUsers.delete(tabId);
  if (method === 'bridge.userPaused') void pauseFromBrowser('debugging-canceled');
}
// 取消调试后自动恢复是用户在设置页里打开的；默认保持暂停，尊重用户点的“取消”。
const AUTO_RESUME_MS = 60_000;
attachEvents(emit);
const groupReleased=(owner:string,tabIds:number[])=>emit('group.released',{owner,tabIds});
attachGroupEvents(groupReleased);

// 停用一条连接：停掉它派来的命令，别的连接不受影响。
function dropLink(link: ServiceLink) {
  link.stop(); links.delete(link.address); ended(link.address);
}
function ended(service: string) {
  for (const [id, activity] of activities) if (activity.service === service) activities.delete(id);
  cancelOperations(service);
}
async function releaseBrowser() { tabUsers.clear(); await detachAll(); }

async function pauseFromBrowser(reason: PauseReason) {
  const config = await changeSettings(config => { config.enabled = false; config.pausedReason = reason; if (reason === 'debugging-canceled' && config.autoResume) config.resumeAt = Date.now() + AUTO_RESUME_MS; else delete config.resumeAt; });
  // 断开前告诉服务原因，chrome_profiles 才能说清这个浏览器为什么离线、怎么恢复。
  if (reason !== 'debugging-canceled') emit('bridge.paused', { reason });
  for (const link of [...links.values()]) dropLink(link);
  if (retry) clearTimeout(retry);
  await releaseBrowser();
  idle = { state: 'paused', message: config.resumeAt ? '调试被取消，1 分钟后自动恢复。' : '已暂停' };
  if (config.resumeAt) retry = setTimeout(() => void connect(), AUTO_RESUME_MS + 1000);
  await chrome.action.setBadgeText({ text: 'OFF' });
}

// 没有 identity 权限（旧清单、测试替身）时就不报账号。
async function signedInAccount() {
  try { return (await chrome.identity.getProfileUserInfo({ accountStatus: chrome.identity.AccountStatus.ANY })).email || undefined; } catch { return undefined; }
}

const host = {
  async profile() {
    // Chrome 登录的 Google 账号，帮用户分清是哪个 Chrome 配置；没登录 Chrome 就没有，不代表网站账号。
    const config = await settings(), account = await signedInAccount();
    // 扩展 ID 让服务认出同一台电脑上装了不同份的 SaltedFish：同名不同 ID 的两份扩展同时调试会被 Chrome 互相断开（executor.ts 的 DEBUGGER_CONFLICT）。
    return { id: config.profileId, label: config.label, instanceId, version: chrome.runtime.getManifest().version, codeVersion: VERSION, userAgent: navigator.userAgent, capabilities: extensionCapabilities(STORE_BUILD), ...(chrome.runtime.id ? { extensionId: chrome.runtime.id } : {}), ...(account ? { account } : {}) };
  },
  command: handle,
  async connected(link: ServiceLink) { protectAdminPages(await settings()); await remember(link); await updateActivity(); },
  disconnected(link: ServiceLink) { ended(link.address); void updateActivity().catch(() => {}); },
};
// 机器名和它的其他地址记进设置：服务没连上、以后断开了，界面上也认得出是哪台，管理页照样受保护。
async function remember({ address: service, service: { machine, addresses = [] } }: ServiceLink) {
  const config = await settings(), more = addresses.filter(item => item !== service && !config.protectedServices?.includes(item));
  if (!more.length && (!machine || connections(config).find(item => item.serviceUrl === service)?.machine === machine)) return;
  await changeSettings(next => {
    if (more.length) next.protectedServices = [...next.protectedServices ?? [], ...more].slice(-32);
    if (!machine) return;
    if (address(next) === service) next.machine = machine; else if (next.others) next.others = next.others.map(item => item.serviceUrl === service ? { ...item, machine } : item);
  });
}
// 配对码里的 127.0.0.1 指 Chrome 这台电脑。别的电脑上只监听本机的服务也写这个地址，拿过来连不上，还会顶掉本机服务的配对：
// 先问本机的服务认不认，不认就什么都不改。
async function checkLocalCode({ serviceUrl, token, pairingId }: BrowserConnection) {
  if (!loopbackAddress(new URL(serviceUrl).hostname)) return;
  const answer = await recognizes(serviceUrl, token, pairingId);
  if (answer !== 'yes') throw new Error(`${answer === 'no' ? '本机的服务不认这个配对码' : '连不上本机的服务'}。在别的电脑生成的，先在那台运行 saltedfish install --host <内网 IP>，再重新生成。`);
}
// 让连接和设置一致：去掉不要的、换了配对的，补上新的。没变的连接不动，正在跑的操作不受影响。
function syncLinks(config: Settings) {
  const wanted = connections(config).filter(item => item.token);
  for (const link of [...links.values()]) { const item = wanted.find(entry => entry.serviceUrl === link.address); if (!item || item.token !== link.credentials.token || item.pairingId !== link.credentials.pairingId) dropLink(link); }
  for (const { serviceUrl, token, pairingId, managerToken } of wanted) if (!links.has(serviceUrl)) links.set(serviceUrl, new ServiceLink(serviceUrl, { token, ...(pairingId ? { pairingId } : {}), ...(managerToken ? { managerToken } : {}) }, host));
  protectAdminPages(config);
  setGroupServices(address(config), inUse);
}
// 连着的、连过的服务的管理页都受保护：哪台电脑上的 Agent 都不能操作任何一个，从哪个地址打开都一样。
// 服务报来之前不知道它还有哪些地址，所以每个地址都带上同一端口的 127.0.0.1（本机、虚拟机、端口转发都可能用它打开）。
const withLoopback = (serviceUrl: string) => [serviceUrl, ...adminOrigins(Number(new URL(serviceUrl).port))];
function protectAdminPages(config: Settings) {
  adminPages.clear();
  for (const { serviceUrl } of connections(config)) {
    const url = new URL(serviceUrl);
    adminPages.set(serviceUrl, [...new Set([serviceUrl, ...(loopbackAddress(url.hostname) ? adminOrigins(Number(url.port)) : []), ...links.get(serviceUrl)?.service.addresses ?? []])]);
  }
  guardedOrigins = [...new Set([...adminOrigins(config.port), ...[...adminPages.values()].flat(), ...[...adminPages.keys(), ...config.protectedServices ?? []].flatMap(withLoopback)])];
  setAdminOrigins(guardedOrigins);
}
async function connect(): Promise<void> {
  if (await reloading) return;
  let config = await settings();
  // 自动恢复的时间到了就打开连接；Service Worker 睡着时由每 30 秒的 alarm 叫醒这里。
  if (!config.enabled && config.resumeAt && Date.now() >= config.resumeAt) config = await changeSettings(next => { next.enabled = true; delete next.resumeAt; delete next.pausedReason; });
  if (!config.enabled) { idle = { state: 'paused', message: config.resumeAt ? '调试被取消，稍后自动恢复。' : '已暂停' }; return; }
  if (!config.token) { idle = { state: 'unpaired', message: '请粘贴配对码。' }; return; }
  idle = undefined; syncLinks(config);
  await Promise.all([...links.values()].map(link => link.connect()));
}

// 会改页面的命令。别的服务上的会话正在用的标签页不能写：各服务只知道自己的会话，只有扩展看得全，旧版服务也靠这里挡住。读取不拦，和同一个服务里一样。
const WRITES = new Set(['page.action', 'page.batch', 'page.upload', 'page.navigate', 'page.jobStart', 'page.dialog', 'tabs.close', 'tabs.detach', 'network.start', 'network.stop']);
const writes = (operation: string, args: JsonObject) => WRITES.has(operation) || operation === 'page.evaluate' && args.readOnly !== true || operation === 'page.wait' && !!args.expression && args.readOnly !== true
  || operation === 'page.cdp' && args.method !== 'Emulation.setFocusEmulationEnabled';
async function useTab(link: ServiceLink, operation: string, args: JsonObject, tabId: number) {
  const writing = writes(operation, args);
  if (writing && links.size > 1) {
    const holder = await claimWrite(tabId, link.address);
    if (holder) throw new BrowserError('TAB_CLAIMED', `这个标签页正由另一台电脑（${serviceName(await settings(), holder)}）上的 Agent 使用，未执行。用 chrome_new_tab 开新标签页，或等它用完。`, NOT_DISPATCHED);
  }
  const users = tabUsers.get(tabId) ?? new Map<string, number>(), now = Date.now();
  // 换了服务来写：上一个早就不碰它的不再收这个标签页的事件；刚读过的留着，它可能正等着某个请求。
  if (writing) for (const [service, at] of users) if (service !== link.address && now - at > GROUP_GRACE_MS) users.delete(service);
  tabUsers.set(tabId, users.set(link.address, now));
}
async function groupReply(link: ServiceLink, operation: string, args: JsonObject) {
  const config = await settings(), several = connections(config).length > 1;
  // 组标题上写明是哪台电脑的 Agent：两台都装了 Claude Code 时，光看名字分不清。主服务的不写。
  const input = operation === 'group.join' && several && link.address !== address(config) ? { ...args, title: `${String(args.title)} · ${serviceName(config, link.address)}`.slice(0, 48) } : args;
  const result = await groupCommand(operation, input, link.address) as JsonObject;
  return typeof result?.elsewhere === 'string' ? { ...result, elsewhere: serviceName(config, result.elsewhere) } : result;
}

async function handle(link: ServiceLink, command: WireCommand, call: LinkCall) {
  const epoch = beginCommand(link.address);
  const changed = () => new BrowserError('CANCELLED', '连接已变化，没有修改。', NOT_DISPATCHED);
  if (command.operation === 'profile.pause') {
    await changeSettings(config => { if (!call.live()) throw changed(); config.enabled = false; });
    call.reply({ type: 'result', id: command.id, result: { paused: true, resume: '请在此配置的扩展里点击继续连接。' } });
    await pauseFromBrowser('agent'); return;
  }
  let result: unknown;
  let error: ReturnType<typeof errorInfo> | undefined;
  // 标签组命令是几毫秒的协调，管理页还会轮询，不能让徽标闪动，也不算 Agent 在操作。
  const grouping = command.operation.startsWith('group.'), tabId = typeof command.args.tabId === 'number' ? command.args.tabId : undefined;
  try {
    if (!grouping) {
      activities.set(command.id, { operation: command.operation, tabId, startedAt: new Date().toISOString(), service: link.address });
      void updateActivity().catch(() => {});
    }
    // 服务和浏览器常在两台电脑上，时钟不一定一致，到期时间按收到命令时的本机时钟算；旧服务只发 deadline。
    const deadline = typeof command.timeoutMs === 'number' ? Date.now() + command.timeoutMs : command.deadline;
    if (Date.now() > deadline) throw new BrowserError('DEADLINE_EXCEEDED','命令已过期，未执行。',{phase:'precondition',outcome:'not_dispatched'});
    if (!link.compatible) throw new BrowserError('SERVICE_UPDATE_REQUIRED','当前扩展的执行修复需要新版服务；请更新服务或刷新回滚后的扩展，未执行动作。',{phase:'precondition',outcome:'not_dispatched'});
    if (command.operation === 'profile.rename') {
      const config = await changeSettings(config => { if (!call.live()) throw changed(); config.label = String(command.args.label); });
      // 名称是这个浏览器的，别的服务也跟着改；旧版服务不认这个事件，下次重连时更新。
      for (const other of links.values()) if (other !== link) other.event('bridge.renamed', { label: config.label });
      result = { label: config.label };
    } else if(command.operation==='downloads.file.read'){
      const id=command.args.downloadId,offset=command.args.offset,length=command.args.length;
      if(!Number.isSafeInteger(id)||Number(id)<0||!Number.isSafeInteger(offset)||Number(offset)<0||!Number.isSafeInteger(length)||Number(length)<1||Number(length)>FILE_CHUNK_BYTES)throw new BrowserError('FILE_TRANSFER_CHUNK','下载读取范围无效。',{phase:'precondition',outcome:'not_dispatched'});
      const download=(await chrome.downloads.search({id:Number(id)}))[0];
      if(!download||download.id!==id||download.state!=='complete'||download.exists===false||download.error)throw new BrowserError('FILE_DOWNLOAD_NOT_READY','此浏览器中的下载尚未完成或已不可用。',{phase:'precondition',outcome:'not_dispatched'});
      const config=await settings();let response;
      try{response=await chrome.runtime.sendNativeMessage(`com.saltedfish.settings.p${config.port}`,{action:'read-download',path:download.filename,offset,length,...(command.args.snapshot?{snapshot:command.args.snapshot}:{})});}
      catch{throw new BrowserError('BROWSER_HELPER_REQUIRED','导出浏览器电脑上的下载文件需要可选的 SaltedFish 本机助手。普通网页操作不受影响。',{phase:'precondition',outcome:'not_dispatched'});}
      if(!response?.ok||!response.file){const code=['LOCAL_FILE_ACCESS_DENIED','LOCAL_FILE_CHANGED'].includes(response?.error?.code)?response.error.code:'BROWSER_HELPER_REQUIRED';throw new BrowserError(code,code==='LOCAL_FILE_CHANGED'?'下载文件已变化，请先核对。':code==='LOCAL_FILE_ACCESS_DENIED'?'下载文件不在本机助手允许读取的目录中。':'请安装或更新浏览器电脑上的 SaltedFish 本机助手后重试。',{phase:'precondition',outcome:'not_dispatched'});}
      const currentDownload=(await chrome.downloads.search({id:Number(id)}))[0];if(currentDownload?.filename!==download.filename||currentDownload.state!=='complete'||currentDownload.exists===false)throw new BrowserError('LOCAL_FILE_CHANGED','下载记录在读取期间变化。',{phase:'precondition',outcome:'not_dispatched'});
      result=response.file;
    } else if (command.operation === 'tab.recover') {
      if (isTabBusy(Number(command.args.tabId))) throw new Error('标签页仍有未结束的操作，暂时不能恢复。');
      result = { idle: true };
    } else if (grouping) result = await groupReply(link, command.operation, command.args);
    else {
      if (tabId !== undefined) await useTab(link, command.operation, command.args, tabId);
      result = await execute(command.operation, command.args, deadline, command.id, epoch);
      if (command.operation === 'tabs.create' && typeof (result as JsonObject)?.tabId === 'number') tabUsers.set((result as { tabId: number }).tabId, new Map([[link.address, Date.now()]]));
    }
  } catch (reason) { error = errorInfo(reason); }
  if (!grouping) { activities.delete(command.id); void updateActivity().catch(() => {}); }
  call.reply({ type: 'result', id: command.id, result, error });
}
// 不再连某个服务：它的标签组全部解散，只有它用过的标签页断开调试。
async function leaveService(service: string) {
  await dissolveGroups({ service }).catch(() => {});
  const only: number[] = [];
  for (const [tabId, users] of tabUsers) if (users.delete(service) && !users.size) { tabUsers.delete(tabId); only.push(tabId); }
  await detachTabs(only);
}
async function summaryOf(config: Settings, link: ServiceLink) {
  const url=new URL(link.address+'/extension/agents');url.searchParams.set('profileId',config.profileId);url.searchParams.set('instanceId',instanceId);if(link.credentials.pairingId)url.searchParams.set('pairingId',link.credentials.pairingId);
  const response=await fetch(url,{headers:{authorization:'Bearer '+link.credentials.token},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw new Error(response.status===404?'服务版本太旧，请升级。':response.status===401||response.status===403?'配对已失效，请重新配对。':'暂时读不到 Agent。');
  if((await settings()).profileId!==config.profileId||links.get(link.address)!==link)throw new Error('连接已变化，请重试。');return await response.json() as JsonObject;
}

chrome.runtime.onMessage.addListener((message: JsonObject, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  void (async () => {
    if (message.type === 'settings.get') {
      const config = await settings(), release = newestRelease(), service = links.get(address(config))?.service ?? { canManage: false };
      // 界面按服务列出来；密钥一律不给设置页。
      const services = connections(config).map((item, index) => { const link = links.get(item.serviceUrl); return { address: item.serviceUrl, primary: index === 0, name: serviceName(config, item.serviceUrl), ...(item.machine ? { machine: item.machine } : {}), status: idle ?? link?.status ?? { state: 'starting', message: '' }, canManage: link?.service.canManage === true }; });
      return { settings: { ...config,serviceUrl:address(config), token: undefined,managerToken:undefined,others:undefined },serviceKnown:!!config.serviceUrl,status:statusOf(config),service:{...service,...(release?{extensionRelease:{version:release.version,versionName:release.versionName}}:{})},services, instanceId, activities: [...activities.values()] };
    }
    if(message.type==='service.summary'){
      const config=await settings(),online=[...links.values()].filter(link=>link.ready);if(!online.length)throw new Error('还没连上服务。');
      const replies=await Promise.all(online.map(link=>summaryOf(config,link).then(data=>({link,data,error:undefined}),(error:unknown)=>({link,data:undefined,error}))));
      const main=replies.find(reply=>reply.link.address===address(config))??replies[0]!;
      if(connections(config).length===1){if(main.error)throw main.error;return main.data;}
      // 几个服务的合在一起，每一项写明是哪台；一台读不到不影响别的。
      const good=replies.filter(reply=>reply.data?.profileId===config.profileId);if(!good.length)throw main.error??new Error('暂时读不到 Agent。');
      const merged=(key:'agents'|'groups')=>good.flatMap(({link,data})=>(Array.isArray(data![key])?data![key] as JsonObject[]:[]).map(item=>({...item,service:serviceName(config,link.address)})));
      return{...(main.data??good[0]!.data),agents:merged('agents'),groups:merged('groups'),versions:Object.fromEntries(good.map(({link,data})=>[link.address,data!.version])),unread:replies.filter(reply=>!good.includes(reply as typeof good[number])).map(reply=>serviceName(config,reply.link.address))};
    }
    if(message.type==='extension.update.offer'){
      if(STORE_BUILD)throw new Error('应用商店版由 Chrome 自动更新。');
      const config=await settings(),link=newestRelease()?.link??[...links.values()].find(item=>item.ready);if(!link)throw new Error('连上服务后才能更新。');if(activities.size||hasActiveOperations())throw new Error('Agent 正在操作，结束后再更新。');
      const nonce=newNonce(),base=link.address,url=new URL(base+'/extension/update');url.searchParams.set('profileId',config.profileId);url.searchParams.set('instanceId',instanceId);url.searchParams.set('nonce',nonce);if(link.credentials.pairingId)url.searchParams.set('pairingId',link.credentials.pairingId);
      const response=await fetch(url,{headers:{authorization:'Bearer '+link.credentials.token},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)});
      if(!response.ok)throw new Error(response.status===404?'服务版本太旧，请先升级。':'拿不到更新信息，请重试。');
      const offer=await response.json() as {version?:unknown;versionName?:unknown;sha256?:unknown;proof?:unknown};
      if(typeof offer.version!=='string'||typeof offer.sha256!=='string'||typeof offer.proof!=='string'||!sameProof(offer.proof,await extensionUpdateProof(link.credentials.token,config.profileId,nonce,offer.version,offer.sha256)))throw new Error('校验失败，文件没动。');
      return{version:offer.version,versionName:String(offer.versionName||offer.version),sha256:offer.sha256,serviceUrl:base};
    }
    if(message.type==='group.show')return await showGroup(Number(message.groupId));
    if(message.type==='group.release'){
      const ended=await dissolveGroups({groupId:Number(message.groupId)});
      for(const item of ended)groupReleased(item.owner,item.tabIds);
      return{released:ended.length>0};
    }
    if(message.type==='extension.update.restart'){
      if(STORE_BUILD)throw new Error('应用商店版由 Chrome 自动更新。');
      if(activities.size||hasActiveOperations())throw new Error('Agent 正在操作，结束后再重新加载。');
      await chrome.storage.local.set({selfUpdate:{from:chrome.runtime.getManifest().version}});
      setTimeout(()=>chrome.runtime.reload(),100);return{restarting:true};
    }
    if(message.type==='service.open'){
      const config=await settings(),target=settingsTarget(typeof message.target==='string'?message.target:'overview');if(target===null)throw new Error('设置目标无效。');
      const chosen=connections(config).find(item=>item.serviceUrl===(message.serviceUrl??address(config)));if(!chosen)throw new Error('没有连着这个服务。');const base=chosen.serviceUrl;
      if(chosen.pairingId&&chosen.managerToken&&links.get(base)?.service.canManage){
        const response=await fetch(base+'/extension/session-code',{method:'POST',headers:{authorization:'Bearer '+chosen.managerToken,'content-type':'application/json'},body:JSON.stringify({pairingId:chosen.pairingId,profileId:config.profileId,instanceId,target}),redirect:'error',signal:AbortSignal.timeout(5000)});
        if(!response.ok)throw new Error('管理权限不可用，请重新登录。');const data=await response.json();const latest=await settings();if(latest.profileId!==config.profileId||!connections(latest).some(item=>item.serviceUrl===base&&item.pairingId===chosen.pairingId))throw new Error('连接已变化，请重新打开。');return{ok:true,url:data.url,authenticated:true};
      }
      if(!chosen.pairingId&&base===`http://127.0.0.1:${config.port}`&&typeof chrome.runtime.sendNativeMessage==='function'){
        try{const result=await chrome.runtime.sendNativeMessage(`com.saltedfish.settings.p${config.port}`,{action:'open-settings',target});if(result?.ok)return{...result,authenticated:true};}catch{/* 本机助手可选，未安装时正常打开当前服务登录页。 */}
      }
      // 走到这里只能直接打开地址；连不上就不开，免得落到浏览器的报错页。
      if(!await reachable(base))return{unreachable:true};
      return{ok:true,url:base+'/#'+target,authenticated:false};
    }
    // 只改开关，不像 settings.save 那样断开重连，Agent 正在做的操作不受影响。
    if (message.type === 'settings.showCursor') {
      if (typeof message.enabled !== 'boolean') throw new Error('开关值无效。');
      const enabled = message.enabled === true, config = await changeSettings(next => { next.showCursor = enabled; });
      return { saved: true, showCursor: config.showCursor !== false };
    }
    if (message.type === 'settings.humanInput') {
      if (typeof message.enabled !== 'boolean') throw new Error('开关值无效。');
      const enabled = message.enabled === true, config = await changeSettings(next => { next.humanInput = enabled; });
      return { saved: true, humanInput: config.humanInput !== false };
    }
    if (message.type === 'settings.autoResume') {
      if (typeof message.enabled !== 'boolean') throw new Error('开关值无效。');
      const enabled = message.enabled === true, config = await changeSettings(next => { next.autoResume = enabled; if (!enabled) delete next.resumeAt; });
      return { saved: true, autoResume: config.autoResume === true };
    }
    // 再连一个服务：别的电脑上的 Agent 也能用这个浏览器。原来的连接不断。
    if (message.type === 'service.add') {
      if (typeof message.connectionCode !== 'string') throw new Error('配对码格式不对。');
      const added = parseBrowserConnection(message.connectionCode.trim());
      await checkLocalCode(added);
      // 监听内网 IP 的服务，它自己那台电脑上的 Chrome 可能已经用 127.0.0.1 连着。
      if ([...links.values()].some(link => link.ready && link.address !== added.serviceUrl && link.service.addresses?.includes(added.serviceUrl))) throw new Error('已经连着这台了。');
      await changeSettings(next => {
        if (!next.token) throw new Error('先连上第一个服务，再加别的。');
        if (added.profileId && added.profileId !== next.profileId) throw new Error('这个配对码是给另一个浏览器的。');
        const fresh = { serviceUrl: added.serviceUrl, pairingId: added.pairingId, token: added.token, ...(added.managerToken ? { managerToken: added.managerToken } : {}) };
        // 已经连着的服务再粘一次配对码，是换新配对，不是多一条。
        if (added.serviceUrl === address(next)) { delete next.managerToken; Object.assign(next, fresh); }
        else if (next.others?.some(item => item.serviceUrl === added.serviceUrl)) next.others = next.others.map(item => item.serviceUrl === added.serviceUrl ? { ...fresh, ...(item.machine ? { machine: item.machine } : {}) } : item);
        else { if (connections(next).length >= MAX_SERVICES) throw new Error(`最多连 ${MAX_SERVICES} 个，先断开不用的。`); next.others = [...next.others ?? [], fresh]; }
        if (added.label && next.label === defaultLabel(next.profileId)) next.label = added.label;
      });
      await connect(); return { saved: true, serviceUrl: added.serviceUrl };
    }
    // 断开一个服务：停掉它派来的操作，解散它的标签组，标签页留着；别的服务不受影响。
    if (message.type === 'service.remove') {
      const target = String(message.serviceUrl);
      const config = await changeSettings(next => {
        const all = connections(next);
        if (!all.some(item => item.serviceUrl === target)) throw new Error('没有连着这个服务。');
        if (all.length === 1) throw new Error('只剩这一个服务，不能断开。要换就到“连接设置”。');
        next.protectedServices = [...new Set([...(next.protectedServices || []), target])].slice(-32);
        if (address(next) === target) { const [first, ...rest] = next.others!; delete next.managerToken; delete next.machine; Object.assign(next, first); next.others = rest; }
        else next.others = next.others!.filter(item => item.serviceUrl !== target);
      });
      const link = links.get(target); if (link) dropLink(link);
      await leaveService(target); if (config.enabled) { syncLinks(config); await updateActivity(); }
      return { removed: true };
    }
    if (message.type === 'settings.save') {
      // 配对密钥是握手 HMAC 的 key，必须与本机服务生成的字符串完全一致：64 位小写十六进制（弹窗已在提交前规范化）。
      // 后台自己把关，不依赖弹窗：带了 token 字段就必须合格，否则整条保存都不执行并明确报错，既不静默丢弃也不写入无效密钥。
      if (message.token !== undefined && !(typeof message.token === 'string' && PAIRING_KEY.test(message.token))) return { error: '配对密钥格式不对，没有保存。' };
      if(message.connectionCode!==undefined&&typeof message.connectionCode!=='string')throw new Error('配对码格式不对。');
      const connection=message.connectionCode===undefined?undefined:parseBrowserConnection(message.connectionCode.trim());
      if(connection)await checkLocalCode(connection);
      // 多个设置页同时提交时串行更新，旧身份确认不能覆盖已完成的重建。
      const update = settingsUpdates.then(async () => {
        const previous = await settings(), config = { ...previous }, before = address(config);
        if(connection){
          if(activities.size||hasActiveOperations())throw new Error('Agent 正在操作，结束后再换。');
          // 扩展重装后身份是新生成的，管理页的“重新连接”把原身份放在配对码里，没配对的扩展接过去。已配对的扩展不能被一个码换掉身份。
          if(config.token&&connection.profileId&&connection.profileId!==config.profileId)throw new Error('这个配对码是给另一个浏览器的。');
          if(typeof message.serviceUrl==='string'&&message.serviceUrl.trim()&&serviceAddress(message.serviceUrl.trim())!==connection.serviceUrl)throw new Error('地址和配对码不一致。');
          config.protectedServices=[...new Set([...(config.protectedServices||[]),address(config)])].slice(-32);
          config.serviceUrl=connection.serviceUrl;config.pairingId=connection.pairingId;config.token=connection.token;config.managerToken=connection.managerToken;delete config.machine;
          // 换成的这个服务原来是另外连着的，就不留两条。
          if(config.others)config.others=config.others.filter(item=>item.serviceUrl!==connection.serviceUrl);
          // 管理页填的名称只替换自动生成的名称，用户在扩展里改过的不动。
          if(connection.label&&config.label===defaultLabel(config.profileId))config.label=connection.label;
          if(connection.profileId)config.profileId=connection.profileId;
        }else if(typeof message.serviceUrl==='string'&&serviceAddress(message.serviceUrl.trim())!==address(config)){
          // 没配对时地址只是记下来，下次打开不用重填；配对之后换服务必须带新配对码。
          if(config.token)throw new Error('换服务要填它的配对码。');
          config.serviceUrl=serviceAddress(message.serviceUrl.trim());
        }
        if (message.resetIdentity === true) {
          if (message.expectedProfileId !== config.profileId) throw new Error('身份已变化，请重新打开再试。');
          if (activities.size || hasActiveOperations()) throw new Error('Agent 正在操作，结束或暂停后再重建。');
        }
        if(config.pairingId&&(message.port!==undefined||message.token!==undefined))throw new Error('请用配对码修改连接。');
        if (typeof message.label === 'string' && message.label.trim()) config.label = message.label.trim().slice(0, 100);
        if (typeof message.port === 'number' && Number.isInteger(message.port) && message.port >= 1024 && message.port <= 65535) { config.port = message.port; setAdminOrigins(adminOrigins(config.port)); }
        if (typeof message.token === 'string') config.token = message.token;
        // 用户自己暂停：断开前告诉服务原因；继续连接时清掉暂停记录。
        if (typeof message.enabled === 'boolean') { if (config.enabled && !message.enabled) { config.pausedReason = 'user'; emit('bridge.paused', { reason: 'user' }); } if (message.enabled) { delete config.pausedReason; delete config.resumeAt; } config.enabled = message.enabled; }
        if (message.resetIdentity === true) {config.profileId = crypto.randomUUID();if(config.pairingId){delete config.pairingId;delete config.managerToken;config.token='';}
          // 别的服务的配对也绑着原身份，一起作废，要重新配对。
          if(config.others){config.protectedServices=[...new Set([...(config.protectedServices||[]),...config.others.map(item=>item.serviceUrl)])].slice(-32);delete config.others;}}
        await chrome.storage.local.set({ settings: config });
        settingsPromise = Promise.resolve(config);
        if (retry) clearTimeout(retry);
        // 名称、身份、开关要重新握手告诉每个服务，全部重连；只动了主服务的连接，别的电脑正在做的不停。
        const after = address(config), everyone = !config.enabled || config.label !== previous.label || config.profileId !== previous.profileId;
        for (const link of [...links.values()]) if (everyone || link.address === before || link.address === after) dropLink(link);
        if (everyone) cancelOperations();
        const kept = connections(config).filter(item => item.token).map(item => item.serviceUrl), left = connections(previous).map(item => item.serviceUrl).filter(item => !kept.includes(item));
        if (after !== before && kept.includes(after) && !connections(previous).some(item => item.serviceUrl === after)) {
          // 用过的标签页也改记到新地址，页面里的事件接着发。
          for (const users of tabUsers.values()) { const at = users.get(before); if (at !== undefined && users.delete(before)) users.set(after, at); }
          await moveService(before, after).catch(() => {});
        } else for (const service of left) await leaveService(service);
        if (!config.enabled) await releaseBrowser();
        await chrome.action.setBadgeText({ text: config.enabled ? '' : 'OFF' });
        await connect(); return { saved: true, profileId: config.profileId };
      });
      settingsUpdates = update.then(() => undefined, () => undefined);
      return update;
    }
    return { error: '未知设置操作' };
  })().then(respond).catch(error => respond({ error: String(error) }));
  return true;
});
// 上传暂存的下载：标签页关了、放久了就删，10 分钟最多查一次。
let sweptAt = 0;
const sweepUploads = () => { if (Date.now() - sweptAt < 600_000) return; sweptAt = Date.now(); void sweepUploadDownloads().catch(() => {}); };
chrome.alarms.onAlarm.addListener(() => { void connect(); sweepUploads(); });
chrome.runtime.onStartup.addListener(() => { void connect(); sweepUploads(); });
chrome.runtime.onInstalled.addListener(() => { void connect(); void announceUpdate().catch(() => {}); });
void chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
void connect();
