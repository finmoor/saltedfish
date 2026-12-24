import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchTestChrome } from './chrome-launch.js';
import { fixture, freePort } from './helpers.js';
import { projectDir } from '../src/config.js';
import { startServer } from '../src/http-server.js';
import { adminPrincipal, bridgeToken } from '../src/auth.js';

// 两台电脑上的服务同时用一个真 Chrome：扩展设置页里“再连一台”，两边同时开标签页、点击、填写、截图、上传，
// 抢不到对方的标签页；一边断线、后台被 Chrome 收走再起来、断开其中一台，另一边照常。
// SECOND_SERVICE_ROOT 指向另一份构建好的服务（例如上一版）时，用它当第二台，核对新旧服务混用。
const product = process.env.PRODUCT_SERVICE_ROOT || projectDir, secondRoot = process.env.SECOND_SERVICE_ROOT;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, what: string, ms = 30000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const value = await read(); if (value) return value; }
  throw new Error('等待超时：' + what);
}
const html = (name: string) => `<!doctype html><meta charset="utf-8"><title>${name}</title><style>body{font:16px sans-serif}</style><h1>${name}</h1>
<button id="go" onclick="this.dataset.count=Number(this.dataset.count||0)+1">点</button><input id="name" aria-label="名称"><input id="file" type="file"><a id="link" href="/linked" target="_blank">打开新页</a>`;

test('两台电脑的服务同时用一个 Chrome', { timeout: 240000 }, async t => {
  const start = async (root: string | undefined) => root ? (await import(pathToFileURL(path.join(root, 'dist/http-server.js')).href)).startServer as typeof startServer : startServer;
  const [startHome, startAway] = [await start(process.env.PRODUCT_SERVICE_ROOT), await start(secondRoot ?? process.env.PRODUCT_SERVICE_ROOT)];
  const home = await fixture({}, startHome), away = await fixture({}, (config, options) => startAway({ ...config, network: { host: '127.0.0.1', publicUrl: `http://127.0.0.1:${config.port}` } }, options));
  type Service = typeof home;
  const port = await freePort(), web = createServer((request, response) => { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(html(decodeURIComponent(request.url!.slice(1)) || 'page')); });
  await new Promise<void>(resolve => web.listen(port, '127.0.0.1', resolve));
  const files = path.join(projectDir, '.local', 'tests', `multi-${randomUUID()}`); await mkdir(files, { recursive: true });
  let closeBrowser = async () => {};
  t.after(async () => { try { await closeBrowser(); } finally { web.closeAllConnections(); await new Promise<void>(resolve => web.close(() => resolve())); await home.cleanup(); await away.cleanup(); await rm(files, { recursive: true, force: true }); } });
  const extension = path.join(home.config.dataDir, 'extension'), userData = path.join(home.config.dataDir, 'chrome'), downloads = path.join(files, 'downloads');
  await cp(path.join(product, 'dist/extension'), extension, { recursive: true });
  await writeFile(path.join(extension, 'pairing.json'), JSON.stringify({ port: home.config.port, token: bridgeToken(home.config) }));
  // 下载目录写进新配置的偏好，不碰真实的“下载”文件夹：第二台按“别的电脑”传文件，扩展要先把它下载过来。
  await mkdir(path.join(userData, 'Default'), { recursive: true }); await mkdir(downloads);
  await writeFile(path.join(userData, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } }));
  away.config.uploadByPath = 'never'; (away.service as any).config.uploadByPath = 'never';
  const browser = await launchTestChrome({ headless: true, pipe: true, userDataDir: userData, enableExtensions: [extension], args: ['--no-first-run'] }); closeBrowser = () => browser.close();
  const profile = await until(() => home.service.broker.listProfiles().find(item => item.online), '连上第一台'), profileId = profile.id;
  const workerTarget = await browser.waitForTarget(target => target.type() === 'service_worker'), extensionId = new URL(workerTarget.url()).host;
  const online = (service: Service) => service.service.broker.profiles.get(profileId);
  const options = await browser.newPage(); await options.setViewport({ width: 420, height: 900 }); await options.goto(`chrome-extension://${extensionId}/options.html`);
  // 设置页和后台在同一个扩展里：用它看 Chrome 自己的标签页和组，后台重启时它还在。
  const chromeApi = <T>(script: string, ...values: unknown[]) => options.evaluate(new Function('...values', `return (async()=>{${script}})()`) as never, ...(values as never[])) as Promise<T>;
  const tabOf = (tabId: number) => chromeApi<{ groupId: number; url: string }>('return chrome.tabs.get(values[0])', tabId), groups = () => chromeApi<{ id: number; title: string }[]>('return chrome.tabGroups.query({})');
  // 只认本扩展自己的调试连接：getTargets 的 attached 把 Puppeteer 的也算进去。
  const debugging = (tabId: number) => chromeApi<boolean>('return chrome.debugger.sendCommand({tabId:values[0]},"Runtime.evaluate",{expression:"1"}).then(()=>true,()=>false)', tabId);
  const session = (service: Service) => {
    const sessionId = randomUUID(), owner = `admin:mcp:${sessionId}`, info = { sessionId, owner, clientInfo: { name: 'test-client', version: '1.0' } };
    service.service.presence.heartbeat(adminPrincipal, info);
    const raw = (name: string, args: Record<string, unknown> = {}) => service.service.invoke(name, { profileId, ...args }, owner) as Promise<any>;
    return { owner, raw, end: () => service.service.presence.remove(adminPrincipal, { sessionId, owner }), async call(name: string, args: Record<string, unknown> = {}) { const result = await raw(name, args); assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.error)}`); return result; } };
  };
  const refused = (result: any, code: string, text?: RegExp) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code, JSON.stringify(result.error)); assert.equal(result.error.outcome, 'not_dispatched'); if (text) assert.match(result.error.message, text); };
  const page = (name: string) => `http://127.0.0.1:${port}/${encodeURIComponent(name)}`;
  const open = async (agent: ReturnType<typeof session>, name: string) => { const { data } = await agent.call('chrome_new_tab', { url: page(name) }); await agent.call('chrome_wait', { tabId: data.tabId, selector: '#go', timeoutMs: 20000 }); return data as { tabId: number; group: { groupId: number; title: string } }; };

  await t.test('在扩展设置页点“再连一台”、粘贴配对码：第二台连上，第一台的连接没断过', async () => {
    const before = online(home);
    const { connectionCode } = await (await fetch(`http://127.0.0.1:${away.config.port}/browser-pairings`, { method: 'POST', headers: { authorization: 'Bearer ' + away.config.token, 'content-type': 'application/json' }, body: JSON.stringify({ label: '测试浏览器' }) })).json();
    await options.waitForFunction(() => !document.querySelector<HTMLElement>('#more-services')!.hidden);
    await options.click('#service-add'); await options.type('#service-code', connectionCode); await options.click('#service-form button[type=submit]');
    await options.waitForSelector('.service-row[data-state=connected]');
    await options.waitForFunction(() => /已连接/.test(document.querySelector('#service-result')!.textContent!));
    assert.ok(online(away)); assert.equal(online(home), before, '第一台没有断开重连');
    assert.equal(await options.$eval('#service-code', node => (node as HTMLInputElement).value), '', '配对码不留在页面上');
  });

  const a = session(home), b = session(away);
  let mine: Awaited<ReturnType<typeof open>>, theirs: typeof mine;

  await t.test('两边同时开标签页、点击、填写、截图、上传，互不干扰', async () => {
    const upload = path.join(files, '附件.txt'); await writeFile(upload, '合成附件');
    const work = async (agent: ReturnType<typeof session>, name: string) => {
      const tab = await open(agent, name), at = { tabId: tab.tabId };
      for (let i = 0; i < 3; i++) await agent.call('chrome_action', { ...at, action: 'click', selector: '#go' });
      await agent.call('chrome_action', { ...at, action: 'fill', selector: '#name', text: `${name} 填的` });
      const shot = await agent.raw('chrome_screenshot', at); assert.equal(shot.ok, true, JSON.stringify(shot.error)); assert.ok(shot.image.data.length > 1000);
      const sent = await agent.call('chrome_upload', { ...at, selector: '#file', paths: [upload], timeoutMs: 30000 });
      const { data } = await agent.call('chrome_evaluate', { ...at, readOnly: true, expression: '({title:document.title,count:document.querySelector("#go").dataset.count,name:document.querySelector("#name").value,file:document.querySelector("#file").files[0]?.name})' });
      assert.deepEqual(data, { title: name, count: '3', name: `${name} 填的`, file: '附件.txt' });
      return { tab, transport: sent.data.transport };
    };
    const [first, second] = await Promise.all([work(a, '家里'), work(b, '开发机')]); mine = first.tab; theirs = second.tab;
    assert.equal(second.transport, 'download', '第二台的文件由扩展从那台的地址下载过来');
    const shown = await groups(); assert.equal(shown.length, 2);
    assert.equal(shown.find(group => group.id === mine.group.groupId)!.title, adminPrincipal.label); assert.ok(shown.find(group => group.id === theirs.group.groupId)!.title.startsWith(`${adminPrincipal.label} · `), '别的电脑的组写明是哪台');
    assert.deepEqual((await home.service.groups.list(profileId)).map(group => group.groupId), [mine.group.groupId]); assert.deepEqual((await away.service.groups.list(profileId)).map(group => group.groupId), [theirs.group.groupId]);
  });

  await t.test('对方正在用的标签页：能读，不能写、不能关、不能接管', async () => {
    const at = { tabId: mine.tabId }, hint = secondRoot ? undefined : /另一台电脑（/;
    assert.equal((await b.call('chrome_evaluate', { ...at, readOnly: true, expression: 'document.title' })).data, '家里');
    assert.ok((await b.call('chrome_inspect', at)).data);
    refused(await b.raw('chrome_action', { ...at, action: 'click', selector: '#go' }), 'TAB_OUTSIDE_GROUP', hint);
    // 上一版服务不认识“另一台”，会放行接管；真写的时候扩展自己挡住。
    if (!secondRoot) refused(await b.raw('chrome_claim_tab', at), 'TAB_CLAIMED', hint); else { await b.raw('chrome_claim_tab', at); refused(await b.raw('chrome_action', { ...at, action: 'click', selector: '#go' }), 'TAB_CLAIMED', /另一台电脑（/); await b.raw('chrome_release_tab', at); }
    refused(await a.raw('chrome_claim_tab', { tabId: theirs.tabId }), 'TAB_CLAIMED', /另一台电脑（/);
    const plain = (name: string, args = {}) => away.service.invoke(name, { profileId, ...at, ...args }, 'not-a-session');
    refused(await plain('chrome_action', { action: 'click', selector: '#go' }), 'TAB_CLAIMED', /另一台电脑（/); refused(await plain('chrome_close_tab'), 'TAB_CLAIMED');
    assert.equal((await a.call('chrome_evaluate', { ...at, readOnly: true, expression: 'document.querySelector("#go").dataset.count' })).data, '3', '一次也没点到');
  });

  await t.test('页面自己打开的新标签页归打开它的那台：用户看着它自己的、第一台的标签页都一样', async () => {
    // 用户看着第一台的标签页时，Chrome 把新标签页的 openerTabId 填成那个标签页：第一台不能因此也当成自己的。
    for (const front of [theirs.tabId, mine.tabId]) {
      await chromeApi('await chrome.tabs.update(values[0],{active:true})', front);
      const { data } = await b.call('chrome_action', { tabId: theirs.tabId, action: 'click', selector: '#link' }), linked = data.openedTabs[0].tabId as number;
      const group = await until(async () => { const [found] = await away.service.groups.list(profileId); return found!.tabs.length === 2 && found; }, '新标签页进了第二台的组'); assert.ok(group.tabs.some(tab => tab.tabId === linked));
      refused(await a.raw('chrome_evaluate', { tabId: linked, expression: '1' }), 'TAB_OUTSIDE_GROUP'); refused(await a.raw('chrome_claim_tab', { tabId: linked }), 'TAB_CLAIMED');
      await b.call('chrome_evaluate', { tabId: linked, expression: '1' }); await b.call('chrome_close_tab', { tabId: linked });
    }
    // 第二台接管的固定标签页没进组：它点开的新标签页，Chrome 放进用户正看着的第一台的组，第一台也不能当成自己的。
    const pinned = await chromeApi<number>('return (await chrome.tabs.create({url:values[0],active:false,pinned:true})).id', page('固定的')); await b.call('chrome_claim_tab', { tabId: pinned }); await b.call('chrome_wait', { tabId: pinned, selector: '#link', timeoutMs: 20000 });
    const { data } = await b.call('chrome_action', { tabId: pinned, action: 'click', selector: '#link' }), strayed = data.openedTabs[0].tabId as number;
    assert.equal((await tabOf(strayed)).groupId, mine.group.groupId); refused(await a.raw('chrome_evaluate', { tabId: strayed, expression: '1' }), 'TAB_OUTSIDE_GROUP');
    await b.call('chrome_evaluate', { tabId: strayed, expression: '1' }); refused(await a.raw('chrome_claim_tab', { tabId: strayed }), 'TAB_CLAIMED');
    await b.call('chrome_close_tab', { tabId: strayed }); await b.call('chrome_release_tab', { tabId: pinned }); await chromeApi('await chrome.tabs.remove(values[0])', pinned);
  });

  await t.test('一台断线：另一台正在做的不停；它自己重连后接着用原来的标签页，期间别人拿不走', async () => {
    const running = a.call('chrome_evaluate', { tabId: mine.tabId, expression: 'new Promise(resolve=>setTimeout(()=>resolve("做完了"),1500))' });
    await sleep(200); online(away)!.socket.terminate(); await until(() => !online(away), '第二台离线');
    refused(await a.raw('chrome_claim_tab', { tabId: theirs.tabId }), 'TAB_CLAIMED');
    assert.equal((await running).data, '做完了');
    await until(() => online(away), '第二台自动重连');
    await b.call('chrome_action', { tabId: theirs.tabId, action: 'click', selector: '#go' });
  });

  await t.test('扩展后台被 Chrome 收走再起来：两台都连回来，各自的标签页还是各自的', async () => {
    const worker = await workerTarget.worker(), [one, two] = [online(home), online(away)]; await worker!.close();
    await until(() => online(home) !== one && online(away) !== two, '旧连接断开');
    // 设置页每 2 秒问一次后台，会把它叫醒；平时靠 30 秒一次的定时器。
    await until(() => online(home) && online(away), '两台都连回来');
    await until(async () => (await a.raw('chrome_tabs')).ok && (await b.raw('chrome_tabs')).ok, '能执行命令');
    await a.call('chrome_action', { tabId: mine.tabId, action: 'click', selector: '#go' }); await b.call('chrome_action', { tabId: theirs.tabId, action: 'click', selector: '#go' });
    refused(await a.raw('chrome_claim_tab', { tabId: theirs.tabId }), 'TAB_CLAIMED'); assert.equal((await groups()).length, 2);
  });

  await t.test('在设置页断开第二台：它的组解散、标签页留着、调试断开；第一台照常，第二台看到浏览器离线', async () => {
    assert.equal(await debugging(theirs.tabId), true);
    await options.bringToFront(); await options.waitForSelector('.service-row[data-state=connected]');
    const leave = () => options.evaluate(() => { const [, button] = document.querySelectorAll<HTMLButtonElement>('.service-row-actions button'); button!.click(); });
    await leave(); assert.ok(online(away), '点一下只是要确认'); await options.waitForFunction(() => document.querySelectorAll('.service-row-actions button')[1]?.textContent === '确认断开'); await leave();
    await until(() => !online(away), '第二台离线'); await options.waitForFunction(() => !document.querySelector('.service-row'));
    assert.equal((await tabOf(theirs.tabId)).groupId, -1); assert.deepEqual((await groups()).map(group => group.id), [mine.group.groupId]);
    assert.equal(await debugging(theirs.tabId), false); assert.equal(await debugging(mine.tabId), true);
    await a.call('chrome_action', { tabId: mine.tabId, action: 'click', selector: '#go' });
    refused(await b.raw('chrome_tabs'), 'PROFILE_OFFLINE');
    await a.call('chrome_claim_tab', { tabId: theirs.tabId });
  });
});
