import { randomBytes } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isNewerVersion } from '../ui/extension-version.js';
import type { ProfileInfo } from './shared.js';

// 浏览器不在服务这台电脑上时，扩展用 chrome.downloads 从这里把文件拉到浏览器那台电脑，再像同机一样把本机路径交给 Chrome。
// 不经 WebSocket 传内容，没有内存上限。地址带一次性令牌，文件检查过之后才发，只经已鉴权的桥接告诉扩展。
export const UPLOAD_FETCH_PATH = '/upload-fetch/';
const TTL_MS = 30 * 60 * 1000, MAX_OFFERS = 256, TOKEN = /^[a-f0-9]{64}$/;
// 能力声明已满 30 个，按扩展代码版本认。
export const uploadFetchSupported = (info: Pick<ProfileInfo, 'codeVersion'>) => !!info.codeVersion && /^\d+(\.\d+)*$/.test(info.codeVersion) && !isNewerVersion('0.3.34', info.codeVersion);

// 扩展给的文件名被盖掉时（CDP 指定了下载目录、下载管理类扩展改名），Chrome 用这里的名字，网页看到的仍是原名。
const disposition = (name: string) => `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())}`;

interface Offer { token: string; profileId: string; path: string; size: number; mtimeMs: number; expires: number }

export class UploadFetches {
  private offers = new Map<string, Offer>();
  constructor(private now = Date.now) {}

  private prune() { for (const [token, offer] of this.offers) if (offer.expires <= this.now()) this.offers.delete(token); }

  // 同一个配置、同一份没变过的文件，有效期内用同一个地址：上一次调用超时后再调，扩展认得出那次下载还在进行，接着等，不从头传。
  async offer(profileId: string, path: string) {
    this.prune();
    const info = await stat(path);
    for (const offer of this.offers.values()) if (offer.profileId === profileId && offer.path === path && offer.size === info.size && offer.mtimeMs === info.mtimeMs) { offer.expires = this.now() + TTL_MS; return { path: UPLOAD_FETCH_PATH + offer.token, size: offer.size }; }
    if (this.offers.size >= MAX_OFFERS) this.offers.delete(this.offers.keys().next().value!);
    const token = randomBytes(32).toString('hex');
    this.offers.set(token, { token, profileId, path, size: info.size, mtimeMs: info.mtimeMs, expires: this.now() + TTL_MS });
    return { path: UPLOAD_FETCH_PATH + token, size: info.size };
  }

  // 支持 bytes=N- 续传：Chrome 遇到网络中断会带 Range 和 If-Range 接着下。文件在发出地址后变了就拒绝，不给浏览器半新半旧的内容。
  async serve(request: IncomingMessage, response: ServerResponse, token: string) {
    this.prune();
    const offer = TOKEN.test(token) ? this.offers.get(token) : undefined;
    const fail = (status: number, error: string) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify({ error })); };
    if (request.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED');
    if (!offer) return fail(404, 'UPLOAD_FETCH_EXPIRED');
    let handle;
    try { handle = await open(offer.path, 'r'); } catch { return fail(410, 'UPLOAD_FILE_GONE'); }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== offer.size || info.mtimeMs !== offer.mtimeMs) { await handle.close(); return fail(409, 'UPLOAD_FILE_CHANGED'); }
      offer.expires = this.now() + TTL_MS;
      const etag = `"${offer.size.toString(36)}-${Math.floor(offer.mtimeMs).toString(36)}"`, range = /^bytes=(\d+)-$/.exec(String(request.headers.range || ''));
      const ifRange = request.headers['if-range'], start = range && (!ifRange || ifRange === etag) ? Number(range[1]) : 0;
      if (start > offer.size) { await handle.close(); response.writeHead(416, { 'content-range': `bytes */${offer.size}`, 'cache-control': 'no-store' }); return response.end(); }
      response.writeHead(start ? 206 : 200, {
        'content-type': 'application/octet-stream', 'content-disposition': disposition(path.basename(offer.path)), 'content-length': offer.size - start, 'accept-ranges': 'bytes', etag, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        ...(start ? { 'content-range': `bytes ${start}-${offer.size - 1}/${offer.size}` } : {}),
      });
      if (offer.size === start) { await handle.close(); return response.end(); }
      const stream = handle.createReadStream({ start, end: offer.size - 1 });
      stream.pipe(response);
      response.on('close', () => stream.destroy());
    } catch (error) { await handle.close().catch(() => {}); if (!response.headersSent) return fail(500, 'UPLOAD_FETCH_FAILED'); response.destroy(error as Error); }
  }

  stats() { this.prune(); return { offers: this.offers.size }; }
}
