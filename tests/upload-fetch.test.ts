import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UploadFetches, UPLOAD_FETCH_PATH, uploadFetchSupported } from '../src/upload-fetch.js';
import { UploadFetch, type StagedDownload } from '../extension/upload-fetch.js';
import { errorInfo, type JsonObject, type WireCommand } from '../src/shared.js';
import { FILE_MAX_BYTES } from '../src/file-limits.js';
import { serviceInternalUrl } from '../src/service-network.js';
import { unifiedFixture, fakeProfile } from './helpers.js';

const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const elsewhere = process.platform === 'win32' ? linux : windows;
const TOKEN = '/upload-fetch/' + 'a'.repeat(64);
const failure = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return errorInfo(error); } assert.fail('应当失败'); };
async function scratch(t: { after: (fn: () => Promise<void>) => void }) { const dir = await mkdtemp(path.join(os.tmpdir(), 'sf-upload-fetch-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

test('扩展按代码版本认下载暂存：0.3.34 起', () => {
  assert.equal(uploadFetchSupported({}), false);
  assert.equal(uploadFetchSupported({ codeVersion: '0.3.33' }), false);
  assert.equal(uploadFetchSupported({ codeVersion: 'test' }), false);
  assert.equal(uploadFetchSupported({ codeVersion: '0.3.34' }), true);
  assert.equal(uploadFetchSupported({ codeVersion: '0.4.0' }), true);
});

test('服务端下载地址：没变的文件沿用同一地址、Range 续传；文件变了、删了、过期、别的方法都拒绝', async t => {
  const dir = await scratch(t), file = path.join(dir, 'a.bin');
  await writeFile(file, '0123456789');
  let clock = 1000;
  const fetches = new UploadFetches(() => clock);
  const server = createServer((request, response) => void fetches.serve(request, response, new URL(request.url!, 'http://x').pathname.slice(UPLOAD_FETCH_PATH.length)));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const offer = await fetches.offer('p1', file);
  assert.match(offer.path, /^\/upload-fetch\/[a-f0-9]{64}$/); assert.equal(offer.size, 10);
  assert.equal((await fetches.offer('p1', file)).path, offer.path, '超时后再调沿用同一地址，扩展才认得出那次下载');
  assert.notEqual((await fetches.offer('p2', file)).path, offer.path, '别的配置另发');

  const full = await fetch(base + offer.path);
  assert.equal(full.status, 200); assert.equal(await full.text(), '0123456789');
  assert.equal(full.headers.get('accept-ranges'), 'bytes'); assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal(full.headers.get('content-disposition'), `attachment; filename="a.bin"; filename*=UTF-8''a.bin`);
  const etag = full.headers.get('etag')!;
  const rest = await fetch(base + offer.path, { headers: { range: 'bytes=4-', 'if-range': etag } });
  assert.equal(rest.status, 206); assert.equal(await rest.text(), '456789'); assert.equal(rest.headers.get('content-range'), 'bytes 4-9/10');
  const stale = await fetch(base + offer.path, { headers: { range: 'bytes=4-', 'if-range': '"other"' } });
  assert.equal(stale.status, 200, 'If-Range 对不上就从头给'); assert.equal(await stale.text(), '0123456789');
  assert.equal((await fetch(base + offer.path, { headers: { range: 'bytes=11-' } })).status, 416);
  assert.equal((await fetch(base + offer.path, { method: 'POST' })).status, 405);
  assert.equal((await fetch(base + UPLOAD_FETCH_PATH + 'zz')).status, 404);

  await writeFile(file, '0123456789AB');
  assert.equal((await fetch(base + offer.path)).status, 409, '发出地址后文件变了，不给半新半旧的内容');
  const changed = await fetches.offer('p1', file);
  assert.notEqual(changed.path, offer.path); assert.equal(changed.size, 12);
  clock += 31 * 60_000;
  assert.equal((await fetch(base + changed.path)).status, 404, '30 分钟没用就失效');
  // 中文、空格、撇号和括号：ASCII 的 filename 用下划线代替，filename* 带原名，Chrome 被盖掉扩展给的名字时用它。
  const named = path.join(dir, "第3集 it's (1).mov"); await writeFile(named, 'v');
  const header = (await fetch(base + (await fetches.offer('p1', named)).path)).headers.get('content-disposition')!;
  assert.ok(header.startsWith(`attachment; filename="_3_ it's (1).mov"; filename*=UTF-8''`), header);
  assert.equal(decodeURIComponent(header.split("UTF-8''")[1]!), path.basename(named)); assert.doesNotMatch(header.split("UTF-8''")[1]!, /['()* ]/);
  const gone = await fetches.offer('p1', file); await rm(file);
  assert.equal((await fetch(base + gone.path)).status, 410);
});

// 假 chrome.downloads：progress 按当时的钟点改下载的状态，sleep 推进钟点。
function downloads() {
  let clock = 0, nextId = 1, list: StagedDownload[] = [];
  const items = new Map<number, any>(), requested: chrome.downloads.DownloadOptions[] = [], removed: number[] = [], erased: number[] = [];
  let progress: (item: any, now: number) => void = () => {};
  const api = {
    download: async (options: chrome.downloads.DownloadOptions) => { const id = nextId++; requested.push(options); items.set(id, { id, state: 'in_progress', danger: 'safe', filename: 'D:\\Downloads\\' + options.filename!.replaceAll('/', '\\'), fileSize: 0, totalBytes: 0, bytesReceived: 0, exists: true, started: clock }); return id; },
    search: async (query: chrome.downloads.DownloadQuery) => { const item = items.get(query.id!); if (!item) return []; progress(item, clock); return [{ ...item }]; },
    removeFile: async (id: number) => { removed.push(id); const item = items.get(id); if (item) item.exists = false; },
    erase: async (query: chrome.downloads.DownloadQuery) => { erased.push(query.id!); items.delete(query.id!); return [query.id!]; },
    cancel: async () => {},
  };
  const store = { get: async () => list.map(entry => ({ ...entry, tabIds: [...entry.tabIds] })), set: async (next: StagedDownload[]) => { list = next; } };
  const fetcher = new UploadFetch(api, store, () => clock, async ms => { clock += ms; });
  const base = 'http://192.168.1.10:17422';
  return {
    fetcher: { fetch: (args: Record<string, unknown>, deadline: number) => fetcher.fetch(args, deadline, base), sweep: (open: Set<number>) => fetcher.sweep(open), tabClosed: (tabId: number) => fetcher.tabClosed(tabId) }, items, requested, removed, erased,
    get list() { return list; }, get clock() { return clock; }, set clock(value: number) { clock = value; },
    progress(fn: (item: any, now: number) => void) { progress = fn; },
  };
}
const done = (item: any, size: number) => Object.assign(item, { state: 'complete', fileSize: size, totalBytes: size, bytesReceived: size });

test('扩展下载暂存：下到“SaltedFish 上传暂存”，下完交本机路径；同一地址再调沿用那次下载', async () => {
  const d = downloads();
  d.progress((item, now) => { if (now - item.started >= 400) done(item, 10); });
  const result = await d.fetcher.fetch({ path: TOKEN, filename: '第3集.mov', size: 10, forTabId: 7 }, d.clock + 30_000);
  assert.equal(result.path, 'D:\\Downloads\\SaltedFish 上传暂存\\1\\第3集.mov'); assert.equal(result.prompted, undefined);
  assert.equal(d.requested[0]!.url, 'http://192.168.1.10:17422' + TOKEN);
  assert.equal(d.requested[0]!.saveAs, false); assert.equal(d.requested[0]!.conflictAction, 'overwrite');
  assert.deepEqual(d.list.map(entry => entry.tabIds), [[7]]);
  await d.fetcher.fetch({ path: TOKEN, filename: '第3集.mov', size: 10, forTabId: 8 }, d.clock + 30_000);
  assert.equal(d.requested.length, 1, '下好的直接用');
  assert.deepEqual(d.list.map(entry => entry.tabIds), [[7, 8]]);
});

test('同名文件分到编号子文件夹，用完的编号再用；同时来的同一地址只下一份', async () => {
  const d = downloads();
  d.progress((item, now) => { if (now - item.started >= 200) done(item, 1); });
  const token = (c: string) => '/upload-fetch/' + c.repeat(64);
  const [first, again, second] = await Promise.all([
    d.fetcher.fetch({ path: token('1'), filename: 'a.mov', size: 1, forTabId: 1 }, d.clock + 5000),
    d.fetcher.fetch({ path: token('1'), filename: 'a.mov', size: 1, forTabId: 1 }, d.clock + 5000),
    d.fetcher.fetch({ path: token('2'), filename: 'A.MOV', size: 1, forTabId: 2 }, d.clock + 5000),
  ]);
  assert.equal(d.requested.length, 2, '同一地址只下一份');
  assert.equal(first.path, again.path); assert.equal(first.path, 'D:\\Downloads\\SaltedFish 上传暂存\\1\\a.mov');
  assert.equal(second.path, 'D:\\Downloads\\SaltedFish 上传暂存\\2\\A.MOV', 'Windows 不分大小写，同名换下一个编号');
  await d.fetcher.tabClosed(1);
  const third = await d.fetcher.fetch({ path: token('3'), filename: 'a.mov', size: 1 }, d.clock + 5000);
  assert.equal(third.path, 'D:\\Downloads\\SaltedFish 上传暂存\\1\\a.mov', '编号 1 空出来了');
});

test('到期没下完返回 UPLOAD_TRANSFER_PENDING，再调接着等，不从头下', async () => {
  const d = downloads();
  d.progress((item, now) => { item.bytesReceived = Math.min(1000, now - item.started); if (now - item.started >= 1000) done(item, 1000); });
  const pending = await failure(d.fetcher.fetch({ path: TOKEN, filename: 'big.mp4', size: 1000 }, d.clock + 500));
  assert.equal(pending.code, 'UPLOAD_TRANSFER_PENDING'); assert.equal(pending.outcome, 'not_dispatched');
  assert.equal(pending.detail?.totalBytes, 1000); assert.ok(Number(pending.detail?.receivedBytes) > 0);
  const result = await d.fetcher.fetch({ path: TOKEN, filename: 'big.mp4', size: 1000 }, d.clock + 5000);
  assert.match(result.path, /big\.mp4$/); assert.equal(d.requested.length, 1);
});

test('弹了“另存为”：文件名迟迟定不下来，到期说明在等用户，下完带 prompted', async () => {
  const d = downloads();
  d.progress((item, now) => { if (now - item.started < 3000) item.filename = ''; else { item.filename = 'E:\\别处\\a.zip'; done(item, 5); } });
  const waiting = await failure(d.fetcher.fetch({ path: TOKEN, filename: 'a.zip', size: 5 }, d.clock + 2000));
  assert.equal(waiting.code, 'UPLOAD_TRANSFER_PENDING'); assert.match(waiting.message, /另存为/);
  const result = await d.fetcher.fetch({ path: TOKEN, filename: 'a.zip', size: 5 }, d.clock + 5000);
  assert.equal(result.path, 'E:\\别处\\a.zip'); assert.equal(result.prompted, true, '上一次调用等过另存为，记在暂存记录里');
  assert.equal(d.requested.length, 1);
  const direct = await d.fetcher.fetch({ path: '/upload-fetch/' + 'c'.repeat(64), filename: 'a.zip', size: 5 }, d.clock + 10_000);
  assert.equal(direct.prompted, true);
});

test('下载中断、被拦、下下来的不对：都未派发；中断和不对的删掉，下次重下', async () => {
  const d = downloads();
  d.progress(item => Object.assign(item, { state: 'interrupted', error: 'FILE_NO_SPACE' }));
  const broken = await failure(d.fetcher.fetch({ path: TOKEN, filename: 'a.bin', size: 5 }, d.clock + 5000));
  assert.equal(broken.code, 'UPLOAD_DOWNLOAD_FAILED'); assert.equal(broken.outcome, 'not_dispatched'); assert.match(broken.message, /磁盘空间/);
  assert.equal(d.list.length, 0); assert.deepEqual(d.erased, [1]);

  // 还在扫描的接着等；有风险的拦下，留着等用户点“保留”。
  d.progress((item, now) => { item.danger = now - item.started < 400 ? 'asyncScanning' : 'file'; });
  const blocked = await failure(d.fetcher.fetch({ path: TOKEN, filename: 'setup.exe', size: 5 }, d.clock + 5000));
  assert.equal(blocked.code, 'UPLOAD_DOWNLOAD_BLOCKED'); assert.equal(blocked.outcome, 'not_dispatched');
  assert.equal(d.requested.length, 2); assert.equal(d.list.length, 1);
  d.progress(item => { item.danger = 'accepted'; done(item, 5); });
  await d.fetcher.fetch({ path: TOKEN, filename: 'setup.exe', size: 5 }, d.clock + 5000);
  assert.equal(d.requested.length, 2, '用户点了保留，接着用那次下载');

  const other = '/upload-fetch/' + 'b'.repeat(64);
  d.progress(item => done(item, 4));
  const wrong = await failure(d.fetcher.fetch({ path: other, filename: 'b.bin', size: 5 }, d.clock + 5000));
  assert.equal(wrong.code, 'UPLOAD_FILE_MISMATCH'); assert.equal(wrong.outcome, 'not_dispatched');
  assert.ok(d.removed.includes(3)); assert.equal(d.list.some(entry => entry.path === other), false);

  // 下好的文件被用户删了：重下。
  d.items.get(2)!.exists = false;
  d.progress(item => done(item, 5));
  await d.fetcher.fetch({ path: TOKEN, filename: 'setup.exe', size: 5 }, d.clock + 5000);
  assert.equal(d.requested.length, 4);
});

test('参数不对、还不知道服务地址：不下载', async () => {
  const d = downloads();
  for (const args of [{ path: '/upload-fetch/zz', filename: 'a', size: 1 }, { path: TOKEN, filename: 'a/b', size: 1 }, { path: TOKEN, filename: '..', size: 1 }, { path: TOKEN, filename: 'a', size: -1 }] as JsonObject[])
    assert.equal((await failure(d.fetcher.fetch(args, d.clock + 1000))).code, 'BROWSER_UPLOAD_INVALID');
  const fresh = new UploadFetch({ download: async () => assert.fail('不该下载'), search: async () => [], removeFile: async () => {}, erase: async () => [], cancel: async () => {} }, { get: async () => [], set: async () => {} });
  assert.equal((await failure(fresh.fetch({ path: TOKEN, filename: 'a', size: 1 }, Date.now() + 1000, ''))).code, 'BROWSER_UPLOAD_INVALID');
  assert.equal(d.requested.length, 0);
});

test('清理：标签页关了删只给它用的；没用上的 1 小时、用上的最多 12 小时', async () => {
  const d = downloads();
  d.progress(item => done(item, 1));
  const token = (c: string) => '/upload-fetch/' + c.repeat(64);
  await d.fetcher.fetch({ path: token('1'), filename: 'one', size: 1, forTabId: 1 }, d.clock + 1000);
  await d.fetcher.fetch({ path: token('2'), filename: 'two', size: 1, forTabId: 1 }, d.clock + 1000);
  await d.fetcher.fetch({ path: token('2'), filename: 'two', size: 1, forTabId: 2 }, d.clock + 1000);
  await d.fetcher.fetch({ path: token('3'), filename: 'three', size: 1 }, d.clock + 1000);
  await d.fetcher.tabClosed(1);
  assert.deepEqual(d.list.map(entry => [entry.path, entry.tabIds]), [[token('2'), [2]], [token('3'), []]]);
  assert.deepEqual(d.removed, [1]);
  await d.fetcher.sweep(new Set([2]));
  assert.equal(d.list.length, 2);
  d.clock += 3600_001;
  await d.fetcher.sweep(new Set([2]));
  assert.deepEqual(d.list.map(entry => entry.path), [token('2')], '没用上的放 1 小时');
  d.clock += 11 * 3600_000;
  await d.fetcher.sweep(new Set([2]));
  assert.deepEqual(d.list, [], '用上的最多 12 小时');
  assert.deepEqual(d.erased.sort(), [1, 2, 3]);
});

test('chrome_upload 给别的电脑上的浏览器：扩展下载过去再按路径设文件，不限大小；旧扩展照旧传内容', async t => {
  const f = await unifiedFixture(); t.after(() => f.cleanup());
  const dir = await scratch(t), video = path.join(dir, '第3集 原片.mov'), size = FILE_MAX_BYTES + 5 * 1024 * 1024, small = path.join(dir, 'a.txt');
  { const handle = await open(video, 'w'); try { await handle.truncate(size); await handle.write(Buffer.from('END'), 0, 3, size - 3); } finally { await handle.close(); } }
  await writeFile(small, 'hello');
  const seen: WireCommand[] = [];
  let prompt = false;
  const handler = async (command: WireCommand) => {
    seen.push(command);
    if (command.operation === 'file.fetch') {
      // 像 Chrome 一样从服务拉：只读末尾几个字节核对地址能用、支持续传。
      const response = await fetch(serviceInternalUrl(f.service.config) + String(command.args.path), { headers: { range: `bytes=${Number(command.args.size) - 3}-` } });
      assert.equal(response.status, 206); assert.equal(await response.text(), command.args.filename === 'a.txt' ? 'llo' : 'END');
      return { path: 'C:\\Users\\u\\Downloads\\SaltedFish 上传暂存\\x\\' + command.args.filename, ...(prompt ? { prompted: true } : {}) };
    }
    if (command.operation === 'file.stage.write') return { nextOffset: Number(command.args.offset) + Buffer.from(String(command.args.base64), 'base64').length };
    if (command.operation === 'page.upload') return { files: command.args.expectedFiles ?? [] };
    return {};
  };
  const remote = await fakeProfile(f.service.config, '别的电脑', handler, undefined, { userAgent: elsewhere, codeVersion: '0.3.34' });
  const result = await f.service.invoke('chrome_upload', { profileId: remote.id, tabId: 3, selector: '#file', paths: [video] }, 'admin');
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const fetched = seen.find(command => command.operation === 'file.fetch')!;
  assert.match(String(fetched.args.path), /^\/upload-fetch\/[a-f0-9]{64}$/);
  assert.deepEqual({ ...fetched.args, path: undefined }, { path: undefined, filename: '第3集 原片.mov', size, forTabId: 3 });
  const uploaded = seen.find(command => command.operation === 'page.upload')!;
  assert.deepEqual(uploaded.args.paths, ['C:\\Users\\u\\Downloads\\SaltedFish 上传暂存\\x\\第3集 原片.mov']);
  assert.deepEqual(uploaded.args.expectedFiles, [{ name: '第3集 原片.mov', size }]);
  assert.equal(seen.some(command => command.operation.startsWith('file.stage')), false);
  assert.deepEqual(result.data, { files: [{ name: '第3集 原片.mov', size }], transport: 'download' });

  // 弹过“另存为”：提示一次，之后这个连接的小文件改回传内容，大文件照旧下载。
  prompt = true; seen.length = 0;
  const prompted = await f.service.invoke('chrome_upload', { profileId: remote.id, tabId: 3, selector: '#file', paths: [small] }, 'admin');
  assert.equal(prompted.ok, true, JSON.stringify(prompted.error)); assert.equal(prompted.warnings?.[0]?.code, 'DOWNLOAD_PROMPT');
  seen.length = 0;
  const smallAgain = await f.service.invoke('chrome_upload', { profileId: remote.id, tabId: 3, selector: '#file', paths: [small] }, 'admin');
  assert.equal(smallAgain.ok, true, JSON.stringify(smallAgain.error));
  assert.equal(seen.some(command => command.operation === 'file.fetch'), false); assert.ok(seen.some(command => command.operation === 'file.stage.begin'));
  seen.length = 0;
  const again = await f.service.invoke('chrome_upload', { profileId: remote.id, tabId: 3, selector: '#file', paths: [video] }, 'admin');
  assert.equal(again.ok, true); assert.equal(again.warnings, undefined, '只提示一次');
  assert.ok(seen.some(command => command.operation === 'file.fetch'));

  // 0.3.33 及更早的扩展：小文件传内容，大文件提示更新扩展，什么都不发。
  const old = await fakeProfile(f.service.config, '旧扩展', handler, undefined, { userAgent: elsewhere, codeVersion: '0.3.33' });
  seen.length = 0;
  const big = await f.service.invoke('chrome_upload', { profileId: old.id, tabId: 3, selector: '#file', paths: [video] }, 'admin');
  assert.equal(big.error?.code, 'EXTENSION_UPDATE_REQUIRED'); assert.equal(big.error?.outcome, 'not_dispatched');
  assert.equal(seen.length, 0);
  assert.equal((await f.service.invoke('chrome_upload', { profileId: old.id, tabId: 3, selector: '#file', paths: [small] }, 'admin')).ok, true);
  assert.ok(seen.some(command => command.operation === 'file.stage.begin'));
});
