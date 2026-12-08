import { BrowserError, NOT_DISPATCHED, type JsonObject } from '../src/shared';

// 浏览器和服务不在同一台电脑时，要上传的文件由这台电脑自己用 chrome.downloads 从服务拉下来，存进“下载”下的暂存文件夹，
// 再像同机上传一样把本机路径交给 DOM.setFileInputFiles：Chrome 自己读文件，不占扩展内存，网页收到的是 Chrome 发的事件。
// 下载完的文件网页上传时还要读，所以等标签页关掉或放久了才删文件和下载记录。
export const UPLOAD_FETCH_MARK = '/upload-fetch/';
const FOLDER = 'SaltedFish 上传暂存', STORE_KEY = 'uploadDownloads';
// 开着“下载前询问保存位置”时 Chrome 弹“另存为”、文件名迟迟定不下来；正常情况几十毫秒就定了。
const PROMPT_MS = 1500, POLL_MS = 200, KEEP_MS = 12 * 3600_000, ORPHAN_MS = 3600_000;
const TOKEN_PATH = /^\/upload-fetch\/[a-f0-9]{64}$/, SAFE = new Set(['safe', 'accepted', 'allowlistedByPolicy', 'deepScannedSafe']);
const validName = (name: string) => name.length > 0 && name.length <= 200 && !/[\\/:\x00-\x1f<>"|?*]/.test(name) && !/[. ]$/.test(name);

// slot：存在 FOLDER/<slot>/<name>。同名的另一个文件还在用时换下一个编号，不用每次新建文件夹（删文件删不掉文件夹）。
export interface StagedDownload { id: number; path: string; at: number; tabIds: number[]; name: string; slot: number; prompted?: true }
type Item = Pick<chrome.downloads.DownloadItem, 'id' | 'state' | 'error' | 'danger' | 'filename' | 'fileSize' | 'totalBytes' | 'bytesReceived' | 'exists'>;
export interface DownloadApi {
  download(options: chrome.downloads.DownloadOptions): Promise<number>;
  search(query: chrome.downloads.DownloadQuery): Promise<Item[]>;
  removeFile(id: number): Promise<void>;
  erase(query: chrome.downloads.DownloadQuery): Promise<number[]>;
  cancel(id: number): Promise<void>;
}
export interface StagedStore { get(): Promise<StagedDownload[]>; set(list: StagedDownload[]): Promise<void> }

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MiB`;
const interrupted = (error: string | undefined) => {
  const reason = !error ? '原因不明' : error === 'FILE_NO_SPACE' || error === 'FILE_TOO_LARGE' ? '浏览器这台电脑的磁盘空间不够' : error === 'USER_CANCELED' ? '下载被取消了（下载列表里点了取消，或“另存为”里点了取消）'
    : error.startsWith('NETWORK_') ? '网络中断' : error.startsWith('SERVER_') ? '服务端的文件变了或地址过期' : error.startsWith('FILE_') ? '写不进下载文件夹' : error;
  return new BrowserError('UPLOAD_DOWNLOAD_FAILED', `把文件下载到浏览器这台电脑时失败：${reason}（${error || 'unknown'}）。再上传一次会重新下载，未设置网页文件。`, NOT_DISPATCHED);
};

export class UploadFetch {
  private base = '';
  // 两次上传可能同时进行：改记录排队做，免得读改写互相覆盖。
  private queue: Promise<unknown> = Promise.resolve();
  private queued<T>(task: () => Promise<T>): Promise<T> { const next = this.queue.then(task); this.queue = next.catch(() => {}); return next; }
  private mutate<T>(change: (list: StagedDownload[]) => { list: StagedDownload[]; value: T }): Promise<T> {
    return this.queued(async () => { const { list, value } = change(await this.store.get()); await this.store.set(list); return value; });
  }
  constructor(private api: DownloadApi, private store: StagedStore, private now = Date.now, private sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {}
  setServiceAddress(address: string) { this.base = address; }
  // 只有暂存下载的地址带这一段：chrome_downloads 和等下载都不报它们。
  static isOwn(url: unknown) { return typeof url === 'string' && url.includes(UPLOAD_FETCH_MARK); }

  // 用在哪个标签页叫 forTabId 不叫 tabId：下载不占着标签页（TAB_BUSY）、不走弹窗队列。
  async fetch(args: JsonObject, deadline: number): Promise<{ path: string; prompted?: true }> {
    const path = args.path, filename = args.filename, size = args.size, tabId = typeof args.forTabId === 'number' ? args.forTabId : undefined;
    if (typeof path !== 'string' || !TOKEN_PATH.test(path) || typeof filename !== 'string' || !Number.isSafeInteger(size) || Number(size) < 0) throw new BrowserError('BROWSER_UPLOAD_INVALID', '下载暂存的参数无效。', NOT_DISPATCHED);
    if (!validName(filename)) throw new BrowserError('BROWSER_UPLOAD_INVALID', `文件名“${filename.slice(0, 80)}”在浏览器那台电脑上存不了（含 \\ / : * ? " < > |、控制字符，结尾是点或空格，或超过 200 字）。改个名再上传，未设置网页文件。`, NOT_DISPATCHED);
    if (!this.base) throw new BrowserError('BROWSER_UPLOAD_INVALID', '还不知道服务地址，未下载。', NOT_DISPATCHED);
    const url = new URL(path, this.base).href;
    // 找已有的和新建放在一个排队步骤里：同时来的两次调用不会各下一份，也不会挑到同一个编号。
    // 同一个地址上次没下完（调用超时）就接着等那次下载；中断了、文件被删了才重下。
    const entry = await this.queued(async () => {
      let list = await this.store.get();
      const found = list.find(staged => staged.path === path), current = found && (await this.api.search({ id: found.id }))[0];
      if (found && current && current.state !== 'interrupted' && !(current.state === 'complete' && !current.exists)) return found;
      if (found) { await this.discard(found.id); list = list.filter(staged => staged.id !== found.id); }
      // 只避开还记着的同名文件（Windows 不分大小写）；没记着的是以前留下的暂存，覆盖掉。
      const same = (staged: StagedDownload) => staged.name.toLowerCase() === filename.toLowerCase();
      let slot = 1; while (list.some(staged => same(staged) && staged.slot === slot)) slot++;
      const id = await this.api.download({ url, filename: `${FOLDER}/${slot}/${filename}`, saveAs: false, conflictAction: 'overwrite' });
      const added: StagedDownload = { id, path, at: this.now(), tabIds: [], name: filename, slot };
      await this.store.set([...list, added]);
      return added;
    });
    if (tabId !== undefined && !entry.tabIds.includes(tabId)) await this.patch(entry.id, staged => { if (!staged.tabIds.includes(tabId)) staged.tabIds.push(tabId); });
    const started = this.now(); let prompted = !!entry.prompted, item: Item | undefined;
    for (;;) {
      [item] = await this.api.search({ id: entry.id });
      if (!item) { await this.forget(entry.id); throw new BrowserError('UPLOAD_DOWNLOAD_FAILED', '暂存的下载记录不见了（可能在下载列表里被删了），再上传一次会重新下载，未设置网页文件。', NOT_DISPATCHED); }
      if (item.state === 'complete') break;
      if (item.state === 'interrupted') { await this.forget(entry.id); throw interrupted(item.error); }
      // 当成有风险的文件拦下来，要用户在下载列表里点“保留”；还在扫描的接着等。
      if (item.danger && !SAFE.has(item.danger as string) && !/Scanning$/.test(item.danger as string)) throw new BrowserError('UPLOAD_DOWNLOAD_BLOCKED', `Chrome 把这个文件当成有风险的下载拦下了（${item.danger}）。请用户在 Chrome 的下载列表里点“保留”后再上传一次，未设置网页文件。`, NOT_DISPATCHED);
      if (!item.filename && this.now() - started > PROMPT_MS && !prompted) { prompted = true; await this.patch(entry.id, staged => { staged.prompted = true; }); }
      if (this.now() >= deadline) throw new BrowserError('UPLOAD_TRANSFER_PENDING', prompted && !item.filename
        ? 'Chrome 弹出了“另存为”，在等用户选位置（这个浏览器开着“下载前询问保存位置”）。用户点保存后再调一次同样的上传会接着用；也可以让用户在 chrome://settings/downloads 关掉它。未设置网页文件。'
        : `文件还在下载到浏览器这台电脑（${mb(item.bytesReceived)}/${mb(Number(size))}）。再调一次同样的上传会接着用这次下载，不从头传；文件大就把 timeoutMs 调长。未设置网页文件。`,
      { ...NOT_DISPATCHED, detail: { receivedBytes: item.bytesReceived, totalBytes: Number(size) } });
      await this.sleep(POLL_MS);
    }
    const name = item.filename.split(/[\\/]/).pop();
    if (item.fileSize !== Number(size) || name !== filename) {
      await this.forget(entry.id);
      throw new BrowserError('UPLOAD_FILE_MISMATCH', `下载到浏览器这台电脑的文件和服务上的不一致（${name}，${item.fileSize} 字节；应为 ${filename}，${size} 字节），已删掉，未设置网页文件。`, NOT_DISPATCHED);
    }
    return { path: item.filename, ...(prompted ? { prompted: true as const } : {}) };
  }

  // 标签页关掉了就删用在它上面的文件；没用上的放 1 小时，用上的最多放 12 小时。
  async sweep(openTabs: Set<number>) {
    const list = await this.store.get(), now = this.now();
    for (const entry of list) {
      const used = entry.tabIds.filter(tabId => openTabs.has(tabId));
      if (!entry.tabIds.length ? now - entry.at > ORPHAN_MS : !used.length || now - entry.at > KEEP_MS) await this.forget(entry.id);
    }
  }
  async tabClosed(tabId: number) {
    const gone = await this.mutate(list => {
      const gone: number[] = [];
      const next = list.map(staged => !staged.tabIds.includes(tabId) ? staged : staged.tabIds.length === 1 ? (gone.push(staged.id), staged) : { ...staged, tabIds: staged.tabIds.filter(id => id !== tabId) });
      return { list: next, value: gone };
    });
    for (const id of gone) await this.forget(id);
  }

  // 按 id 改存着的那条，不拿手里的旧副本覆盖：同时进行的上传可能刚改过它。
  private async patch(id: number, change: (staged: StagedDownload) => void) {
    await this.mutate(list => ({ list: list.map(staged => { if (staged.id !== id) return staged; const copy = { ...staged, tabIds: [...staged.tabIds] }; change(copy); return copy; }), value: undefined }));
  }
  private async discard(id: number) {
    await this.api.cancel(id).catch(() => {});
    await this.api.removeFile(id).catch(() => {});
    await this.api.erase({ id }).catch(() => []);
  }
  private async forget(id: number) {
    await this.discard(id);
    await this.mutate(list => ({ list: list.filter(staged => staged.id !== id), value: undefined }));
  }
}

export const uploadFetch = new UploadFetch(
  { download: options => chrome.downloads.download(options), search: query => chrome.downloads.search(query), removeFile: id => chrome.downloads.removeFile(id), erase: query => chrome.downloads.erase(query), cancel: id => chrome.downloads.cancel(id) },
  { get: async () => ((await chrome.storage.local.get(STORE_KEY))[STORE_KEY] as StagedDownload[] | undefined) ?? [], set: list => chrome.storage.local.set({ [STORE_KEY]: list }) },
);
