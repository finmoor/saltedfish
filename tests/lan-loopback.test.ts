/// <reference path="../extension/page-runtime-source.d.ts" />
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from './helpers.js';
import { fakeChrome, stubPageRuntime } from './fake-chrome.js';
import { startServer } from '../src/http-server.js';
import { assertAddressHere, assertServiceStopped } from '../src/service-config.js';
import { privateAddress } from '../src/service-address.js';

// 服务监听内网 IP 时，127.0.0.1 的同一端口也开着给本机用：改监听之前连好的本机 Chrome 和 Agent 不用重连，内网 IP 没了也只影响别的电脑。
// 真实的服务和扩展后台，只有 Chrome 是假的；要有一块内网网卡。
const host = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal && privateAddress(item.address))?.address;
const lan = (address = host!) => fixture({}, config => startServer({ ...config, directConnections: true, network: { host: address, publicUrl: `http://${address}:${config.port}`, allowInsecureLan: true } }));
const dashboard = async (f: Awaited<ReturnType<typeof fixture>>) => await (await fetch(`http://127.0.0.1:${f.config.port}/dashboard`, { headers: { authorization: 'Bearer ' + f.config.token } })).json() as { serviceUrl: string; lanAddress?: string; lanDown?: boolean };
type Service = Awaited<ReturnType<typeof fixture>>;
const platform = { win32: 'Windows NT 10.0; Win64; x64', darwin: 'Macintosh; Intel Mac OS X 10_15_7', linux: 'X11; Linux x86_64' }[process.platform as string];
async function until(read: () => unknown, what: string) {
  for (let i = 0; i < 400; i++) { if (await read()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error(`等待超时：${what}`);
}

test('内网 IP 和 127.0.0.1 都打得开：管理页、扩展来源的请求和本机 Agent 的 /mcp', { skip: !host }, async t => {
  const f = await lan(); t.after(() => f.cleanup());
  const client = f.service.state.createClient('本机 Agent', '*');
  for (const origin of [`http://${host}:${f.config.port}`, `http://127.0.0.1:${f.config.port}`]) {
    assert.equal((await (await fetch(origin + '/health')).json()).serviceUrl, `http://${host}:${f.config.port}`, '对外的地址只有一个');
    assert.equal((await fetch(origin + '/')).status, 200);
    const sdk = new Client({ name: 'lan-loopback', version: '1' });
    await sdk.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + client.token } } }));
    assert.equal((await sdk.listTools()).tools.length, 46); await sdk.close();
  }
  const shown = await dashboard(f); assert.deepEqual([shown.lanAddress, shown.lanDown], [undefined, undefined], '别的电脑连得上，不用提示');
});

test('同一个安装不会起两个服务：127.0.0.1 上的端口已经有人用就不启动，内网那边也不留着', { skip: !host }, async t => {
  const first = await lan(); t.after(() => first.cleanup());
  await assert.rejects(startServer({ ...first.config, network: { host: '192.168.253.253', publicUrl: `http://192.168.253.253:${first.config.port}`, allowInsecureLan: true } }), /EADDRINUSE/);
  assert.equal((await fetch(`http://${host}:${first.config.port}/health`)).status, 200);
});

test('内网 IP 没了：本机照常，管理页给出改监听的命令；地址回来后自己接上', { skip: !host }, async t => {
  // 前几次监听内网 IP 都失败：地址不在，中间一次端口被占；之后照常。
  const { listen } = Server.prototype, failures = ['EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'EADDRINUSE'];
  mock.method(Server.prototype, 'listen', function (this: Server, ...args: any[]) {
    const code = args[1] === host ? failures.shift() : undefined; if (!code) return (listen as any).apply(this, args);
    this.once('listening', args[2]); queueMicrotask(() => this.emit('error', Object.assign(new Error('listen ' + code), { code }))); return this;
  });
  const said = mock.method(console, 'error', () => {}); mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => { mock.timers.reset(); mock.restoreAll(); });
  const f = await lan(); t.after(() => f.cleanup()); const outside = `http://${host}:${f.config.port}/health`, reach = () => fetch(outside).then(reply => reply.status, () => 0);
  assert.equal((await fetch(`http://127.0.0.1:${f.config.port}/health`)).status, 200); assert.equal(await reach(), 0);
  const down = await dashboard(f); assert.equal(down.lanDown, true); assert.ok(down.lanAddress === undefined || privateAddress(down.lanAddress));
  for (let i = 0; i < 3; i++) { assert.equal(await reach(), 0); mock.timers.tick(30000); for (let j = 0; j < 3; j++) await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(await reach(), 200); assert.equal((await dashboard(f)).lanDown, undefined);
  assert.deepEqual(said.mock.calls.map(call => /没有 \S+ 这个地址|没有监听|已监听/.exec(String(call.arguments[0]))?.[0]), [`没有 ${host} 这个地址`, '没有监听', '已监听'], '原因没变就不重复记');
});

test('要监听的地址不在这台电脑上：安装前就说清楚；原来监听的地址没了，照样能改配置', async t => {
  await assertAddressHere('127.0.0.1'); await assert.rejects(assertAddressHere('192.168.253.253'), /没有 192\.168\.253\.253 这个地址，没有改动/);
  const f = await lan('192.168.253.253'); t.after(() => f.cleanup()); mock.restoreAll();
  const config = { ...f.config, network: { host: '192.168.253.253', publicUrl: `http://192.168.253.253:${f.config.port}`, allowInsecureLan: true } };
  await assert.rejects(assertServiceStopped(config), /服务端口仍在使用/, '还在跑：127.0.0.1 上占着'); await f.close(); await assertServiceStopped(config);
});

test('只监听本机的服务把内网 IP 告诉管理页，管理页用它拼出改监听的命令', async t => {
  const f = await fixture(); t.after(() => f.cleanup());
  const { lanAddress, lanDown, serviceUrl } = await dashboard(f); assert.equal(lanDown, undefined);
  assert.equal(serviceUrl, `http://127.0.0.1:${f.config.port}`); assert.ok(lanAddress === undefined || privateAddress(lanAddress), '没有内网 IP 就不给');
});

test('本机 Chrome 经 127.0.0.1 连着监听内网 IP 的服务', { skip: !host || !platform }, async t => {
  await stubPageRuntime();
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: `Mozilla/5.0 (${platform}) Chrome/158.0.0.0` }, configurable: true });
  const home = await lan(), away = await fixture({}, config => startServer({ ...config, network: { host: '127.0.0.1', publicUrl: `http://127.0.0.1:${config.port}` } }));
  const loopback = `http://127.0.0.1:${home.config.port}`, outside = `http://${host}:${home.config.port}`, awayUrl = `http://127.0.0.1:${away.config.port}`;
  const profileId = randomUUID(), browser = fakeChrome(), first = await home.pairings.create({ label: '个人', canManage: true }), { message } = browser;
  // 改监听之前配好的：地址还是 127.0.0.1。port 是首次加载时的默认端口，和这个服务的不一样。
  browser.local.settings = { profileId, label: '个人', port: 40000, protectedServices: ['http://192.168.1.10:45678'], serviceUrl: loopback, pairingId: first.pairingId, token: first.token, managerToken: first.managerToken, enabled: true };
  (globalThis as any).chrome = browser.chrome; (globalThis as any).WebSocket = browser.WebSocket;
  await import('../extension/background.js');
  t.after(async () => { await message({ type: 'settings.save', enabled: false }); await home.cleanup(); await away.cleanup(); });
  const states = async () => ((await message({ type: 'settings.get' })).services as { status: { state: string } }[]).map(item => item.status.state).join();
  const code = async (service: Service, address: string) => (await (await fetch(address + '/browser-pairings', { method: 'POST', headers: { authorization: 'Bearer ' + service.config.token, 'content-type': 'application/json' }, body: JSON.stringify({ label: '个人' }) })).json()).connectionCode as string;
  await until(async () => await states() === 'connected', '沿用原来的配对连上');
  assert.equal(home.service.broker.profiles.get(profileId)!.info.sameMachine, true);

  await t.test('点“管理页”开在扩展连着的那个地址', async () => {
    const opened = await message({ type: 'service.open', target: 'overview' });
    assert.equal(opened.authenticated, true, JSON.stringify(opened)); assert.ok(opened.url.startsWith(loopback + '/?target=overview#'), opened.url);
  });

  await t.test('同一个服务的内网地址不再加一条', async () => {
    assert.match((await message({ type: 'service.add', connectionCode: await code(home, outside) })).error, /已经连着这台/);
    assert.equal((browser.local.settings as any).others, undefined);
  });

  // 管理页有两个来源，别的电脑上的 Agent 都碰不到；换成从内网地址连，两个来源也都算。
  const guarded = async () => {
    const principal = away.service.state.principal(away.service.state.createClient(randomUUID(), [profileId]).id)!;
    // 最后一个是以前连过的服务：它没说过还有哪些地址，同一端口的 127.0.0.1 也算。
    for (const origin of [loopback, `http://localhost:${home.config.port}`, outside, 'http://127.0.0.1:45678']) {
      const tab = await browser.chrome.tabs.create({ url: origin + '/?target=accounts#' + 'c'.repeat(64) });
      const call = (name: string, args: Record<string, unknown>) => away.service.invoke(name, { profileId, tabId: tab.id, ...args }, `${principal.id}:x`, principal) as Promise<any>;
      const read = await call('chrome_evaluate', { expression: '1', readOnly: true }); assert.equal(read.error?.code, 'ADMIN_PAGE_PROTECTED', `${origin} ${JSON.stringify(read)}`);
      const seen = away.service.broker.events(profileId, undefined, 0).events.filter(event => event.method === 'tabs.created').at(-1)!;
      assert.equal((seen.params as any).url, '', `${origin} 的地址带着登录码，不发给别的服务`); await browser.chrome.tabs.remove(tab.id);
    }
  };
  await t.test('管理页的两个来源都受保护', async () => {
    assert.equal((await message({ type: 'service.add', connectionCode: await code(away, awayUrl) })).saved, true); await until(async () => await states() === 'connected,connected', '两台都连着');
    await guarded(); assert.ok((browser.local.settings as any).protectedServices.includes(outside), '记进设置：后台重启后还没连上时也受保护');
  });

  await t.test('改从内网地址连：配对码不用先核对，两个来源仍受保护', async () => {
    for (const { id } of home.pairings.list()) await fetch(`${loopback}/browser-pairings/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + home.config.token } });
    assert.equal((await message({ type: 'settings.save', connectionCode: await code(home, outside) })).saved, true); await until(async () => await states() === 'connected,connected', '换地址后两台都连着');
    assert.equal((browser.local.settings as any).serviceUrl, outside); await guarded();
  });

  await t.test('断开以后，它的管理页照样受保护，几个地址都算', async () => {
    assert.equal((await message({ type: 'service.remove', serviceUrl: outside })).removed, true); await until(async () => await states() === 'connected', '只剩另一台');
    await guarded();
  });
});
