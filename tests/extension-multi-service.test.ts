/// <reference path="../extension/page-runtime-source.d.ts" />
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { fakeChrome, stubPageRuntime } from './fake-chrome.js';
import { startServer } from '../src/http-server.js';
import { adminPrincipal, bridgeToken } from '../src/auth.js';

// 一个浏览器同时连两个服务（两台电脑）：真实的扩展后台、执行器和两个真实服务，只有 Chrome 是假的。
// 核对两边各用各的标签页、互不插手，断开或关掉其中一个不影响另一个。
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 1200; i++) { const value = await read(); if (value) return value; await sleep(25); }
  throw new Error(`等待超时：${what}`);
}
const direct = () => fixture({}, config => startServer({ ...config, network: { host: '127.0.0.1', publicUrl: `http://127.0.0.1:${config.port}` } }));
type Service = Awaited<ReturnType<typeof fixture>>;

test('一个浏览器同时连两个服务', async t => {
  await stubPageRuntime();
  const machine = mock.method(os, 'hostname', () => 'desk-pc'); t.after(() => machine.mock.restore());
  const home = await fixture(), away = await direct();
  const profileId = randomUUID(), browser = fakeChrome(), addressOf = (service: Service) => `http://127.0.0.1:${service.config.port}`;
  browser.local.settings = { profileId, label: '个人', port: home.config.port, token: bridgeToken(home.config), enabled: true };
  (globalThis as any).chrome = browser.chrome; (globalThis as any).WebSocket = browser.WebSocket;
  // 上一个后台被 Chrome 收走时连着调试的标签页，和开着 DevTools 的标签页。
  const leftover = await browser.chrome.tabs.create({ url: 'https://leftover.example/' }), devtools = await browser.chrome.tabs.create({ url: 'https://devtools.example/' });
  browser.attached.add(leftover.id); browser.foreign.add(devtools.id);
  await import('../extension/background.js');
  const { message } = browser, online = (service: Service) => service.service.broker.profiles.get(profileId);
  // 无论成败都暂停扩展，清掉心跳和重连定时器，测试进程才会退出。
  t.after(async () => { await message({ type: 'settings.save', enabled: false }); await home.cleanup(); await away.cleanup(); });
  const code = async (service: Service, options: Record<string, unknown> = {}) => (await (await fetch(addressOf(service) + '/browser-pairings', { method: 'POST', headers: { authorization: 'Bearer ' + service.config.token, 'content-type': 'application/json' }, body: JSON.stringify({ label: '个人', ...options }) })).json()).connectionCode as string;
  const session = (service: Service) => {
    const sessionId = randomUUID(), owner = `admin:mcp:${sessionId}`;
    const beat = () => { service.service.presence.heartbeat(adminPrincipal, { sessionId, owner, clientInfo: { name: 'test', version: '1' } }); };
    beat();
    return { owner, beat, end: () => service.service.presence.remove(adminPrincipal, { sessionId, owner }), call: (name: string, args: Record<string, unknown> = {}) => service.service.invoke(name, { profileId, ...args }, owner) as Promise<any> };
  };
  const open = async (agent: ReturnType<typeof session>, url: string) => { const result = await agent.call('chrome_new_tab', { url }); assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data as { tabId: number; group?: { groupId: number; title: string } }; };
  const ok = (result: any) => { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; };
  const refused = (result: any, code: string, text?: RegExp) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code, JSON.stringify(result.error)); assert.equal(result.error.outcome, 'not_dispatched'); if (text) assert.match(result.error.message, text); };
  const services = async () => (await message({ type: 'settings.get' })).services as { address: string; name: string; primary: boolean; status: { state: string } }[];

  // 服务登记浏览器在前，扩展处理完握手在后：以扩展自己显示的状态为准。
  const connected = (count: number) => until(async () => { const list = await services(); return list.length === count && list.every(item => item.status.state === 'connected'); }, `${count} 个服务都连着`);
  await connected(1);
  const first = online(home)!;

  await t.test('上一个后台遗留的调试连接先断开，标签页照常能用；不算用户取消调试，不暂停', async () => {
    for (const tabId of [leftover.id, devtools.id]) assert.equal((await home.service.invoke('chrome_evaluate', { profileId, tabId, expression: '1+2' }, 'plain') as any).data, 3);
    await sleep(50); assert.equal(online(home), first, '没有断开'); assert.equal((browser.local.settings as any).enabled, true); assert.ok(browser.attached.has(leftover.id));
    for (const tabId of [leftover.id, devtools.id]) await browser.chrome.tabs.remove(tabId);
  });

  await t.test('再连一个服务：原来的连接不断，界面列出两台；配对码和密钥不进界面', async () => {
    assert.deepEqual((await services()).map(item => [item.address, item.name, item.primary]), [[addressOf(home), 'desk-pc', true]]);
    machine.mock.mockImplementation(() => 'lab-pc');
    assert.deepEqual(await message({ type: 'service.add', connectionCode: await code(away) }), { saved: true, serviceUrl: addressOf(away) });
    await connected(2);
    assert.equal(online(home), first, '第一条连接没有断开重连');
    assert.deepEqual((await services()).map(item => [item.address, item.name, item.primary]), [[addressOf(home), 'desk-pc', true], [addressOf(away), 'lab-pc', false]]);
    const shown = JSON.stringify(await message({ type: 'settings.get' })), saved = browser.local.settings as any;
    for (const secret of [saved.token, saved.others[0].token, saved.others[0].pairingId]) assert.ok(!shown.includes(secret), '设置页拿不到配对凭据');
  });

  const a = session(home), b = session(away);
  let mine: Awaited<ReturnType<typeof open>>, theirs: typeof mine;

  await t.test('两边同时开标签页、执行脚本，各进各的组；别的电脑的组标题带机器名', async () => {
    [mine, theirs] = await Promise.all([open(a, 'https://a.example/'), open(b, 'https://b.example/')]);
    assert.notEqual(mine.group!.groupId, theirs.group!.groupId);
    assert.equal(mine.group!.title, adminPrincipal.label); assert.equal(theirs.group!.title, `${adminPrincipal.label} · lab-pc`);
    assert.deepEqual(await Promise.all([a.call('chrome_evaluate', { tabId: mine.tabId, expression: '1+1' }).then(ok), b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '2+2' }).then(ok)]), [2, 4]);
    const [ours] = await home.service.groups.list(profileId), [others] = await away.service.groups.list(profileId);
    assert.deepEqual([(await home.service.groups.list(profileId)).length, ours!.groupId], [1, mine.group!.groupId], '只列自己的组');
    assert.deepEqual([(await away.service.groups.list(profileId)).length, others!.groupId], [1, theirs.group!.groupId]);
  });

  await t.test('正由另一台电脑使用的标签页：能读，不能写、不能接管，报错写明是哪台', async () => {
    assert.equal(ok(await b.call('chrome_evaluate', { tabId: mine.tabId, expression: '40+2', readOnly: true })), 42);
    refused(await b.call('chrome_evaluate', { tabId: mine.tabId, expression: '1' }), 'TAB_OUTSIDE_GROUP', /另一台电脑（desk-pc）/);
    refused(await b.call('chrome_claim_tab', { tabId: mine.tabId }), 'TAB_CLAIMED', /另一台电脑（desk-pc）/);
    refused(await a.call('chrome_claim_tab', { tabId: theirs.tabId }), 'TAB_CLAIMED', /另一台电脑（lab-pc）/);
    // 不经过标签组的调用（任务、旧版服务不认 elsewhere）由扩展自己挡住，一步也没执行。
    const before = browser.commands.length;
    refused(await away.service.invoke('chrome_evaluate', { profileId, tabId: mine.tabId, expression: '1' }, 'plain-owner'), 'TAB_CLAIMED', /另一台电脑（desk-pc）/);
    refused(await away.service.invoke('chrome_close_tab', { profileId, tabId: mine.tabId }, 'plain-owner'), 'TAB_CLAIMED');
    assert.equal(browser.commands.length, before, '没有派发任何调试命令'); assert.ok(browser.tabs.has(mine.tabId));
  });

  await t.test('一边对账、结束会话，不解散另一边的组', async () => {
    for (let i = 0; i < 3; i++) { await away.service.groups.reconcile(); await home.service.groups.reconcile(); }
    assert.equal(browser.groups.size, 2);
    const extra = session(away), opened = await open(extra, 'https://c.example/'); extra.end();
    await until(() => browser.tabs.get(opened.tabId)!.groupId === -1, '那个会话的组解散');
    assert.equal(browser.groups.size, 2); assert.equal(browser.tabs.get(mine.tabId)!.groupId, mine.group!.groupId);
    // 对方会话结束后标签页可以接管，但不会当成自己原来的会话自动接回：两边的 Agent 编号各管各的。
    refused(await a.call('chrome_evaluate', { tabId: opened.tabId, expression: '1' }), 'TAB_OUTSIDE_GROUP', /chrome_claim_tab 接管/);
    assert.equal(ok(await a.call('chrome_claim_tab', { tabId: opened.tabId })).group.groupId, mine.group!.groupId);
    ok(await a.call('chrome_close_tab', { tabId: opened.tabId }));
  });

  await t.test('固定的标签页进不了组：一边正在写，另一边两分钟内不能插进来', async () => {
    const tab = await browser.chrome.tabs.create({ url: 'https://pinned.example/', active: false }); await browser.chrome.tabs.update(tab.id, { pinned: true });
    ok(await a.call('chrome_claim_tab', { tabId: tab.id }));
    refused(await b.call('chrome_claim_tab', { tabId: tab.id }), 'TAB_CLAIMED', /desk-pc/);
    ok(await a.call('chrome_evaluate', { tabId: tab.id, expression: '1' }));
    refused(await b.call('chrome_evaluate', { tabId: tab.id, expression: '1' }), 'TAB_OUTSIDE_GROUP', /desk-pc/);
    ok(await a.call('chrome_release_tab', { tabId: tab.id }));
    ok(await b.call('chrome_claim_tab', { tabId: tab.id })); ok(await b.call('chrome_evaluate', { tabId: tab.id, expression: '1' }));
    // 会话结束，占用跟着没了，不用等两分钟。
    const brief = session(away); ok(await b.call('chrome_release_tab', { tabId: tab.id })); ok(await brief.call('chrome_claim_tab', { tabId: tab.id })); ok(await brief.call('chrome_evaluate', { tabId: tab.id, expression: '1' })); refused(await a.call('chrome_claim_tab', { tabId: tab.id }), 'TAB_CLAIMED');
    brief.end(); await until(async () => (await a.call('chrome_claim_tab', { tabId: tab.id })).ok, '会话结束后可以接管');
    ok(await a.call('chrome_release_tab', { tabId: tab.id })); await browser.chrome.tabs.remove(tab.id);
  });

  await t.test('两边同时接管同一个标签页：只有一边成功，它能写', async () => {
    for (let i = 0; i < 6; i++) {
      // 普通的、固定的、用户拖进其中一边的组的；两边轮流先发。
      const tab = await browser.chrome.tabs.create({ url: `https://race${i}.example/`, active: false }), kind = i % 3, both = i % 2 ? [b, a] : [a, b];
      if (kind === 1) await browser.chrome.tabs.update(tab.id, { pinned: true }); if (kind === 2) await browser.chrome.tabs.group({ tabIds: [tab.id], groupId: mine.group!.groupId });
      const claims = await Promise.all(both.map(agent => agent.call('chrome_claim_tab', { tabId: tab.id }))), writes = await Promise.all(both.map(agent => agent.call('chrome_evaluate', { tabId: tab.id, expression: '1' })));
      assert.deepEqual(claims.map(item => item.ok).sort(), [false, true], JSON.stringify(claims.map(item => item.error))); assert.deepEqual(writes.map(item => item.ok), claims.map(item => item.ok), '接管成功的那边能写');
      assert.equal([home, away].filter(service => service.service.broker.leaseSnapshot().some(lease => lease.tabId === tab.id)).length, 1, '没抢到的不留占用');
      for (const agent of both) await agent.call('chrome_release_tab', { tabId: tab.id }); await browser.chrome.tabs.remove(tab.id);
    }
  });

  await t.test('页面自己打开的新标签页只归打开它的会话：用户正看着别的会话的标签页，Chrome 填错 opener、放错组也一样', async () => {
    const neighbour = session(home), beside = await open(neighbour, 'https://beside.example/');
    for (const [opener, by, name] of [[theirs, b, /lab-pc/], [beside, neighbour, undefined]] as const) {
      ok(await by.call('chrome_evaluate', { tabId: opener.tabId, expression: '1' }));
      for (const groupId of [opener.group!.groupId, mine.group!.groupId, -1]) {
        const tabId = browser.openFromPage(opener.tabId, 'https://opened.example/', mine.tabId, { groupId }); await until(() => browser.tabs.get(tabId)!.groupId === opener.group!.groupId, '进打开它的会话的组');
        refused(await a.call('chrome_evaluate', { tabId, expression: '1' }), 'TAB_OUTSIDE_GROUP', name); refused(await a.call('chrome_claim_tab', { tabId }), 'TAB_CLAIMED', name);
        assert.equal(ok(await a.call('chrome_tabs')).items.find((tab: any) => tab.tabId === tabId).openerTabId, opener.tabId, '列表里也是真正的发起方');
        assert.equal((await a.call('chrome_wait_tab', { openerTabId: mine.tabId, excludeTabIds: [], timeoutMs: 150 })).error?.code, 'WAIT_TIMEOUT');
        assert.equal(ok(await by.call('chrome_wait_tab', { openerTabId: opener.tabId, excludeTabIds: [], timeoutMs: 1000 })).tabId, tabId); assert.equal(ok(await by.call('chrome_evaluate', { tabId, expression: '2+2' })), 4);
        assert.deepEqual((await home.service.groups.list(profileId)).find(group => group.groupId === mine.group!.groupId)!.tabs.map(tab => tab.tabId), [mine.tabId]);
        ok(await by.call('chrome_close_tab', { tabId }));
      }
    }
    neighbour.end(); await until(() => browser.tabs.get(beside.tabId)!.groupId === -1, '那个会话的组解散'); await browser.chrome.tabs.remove(beside.tabId);
    // 两个页面同时开新标签页，分不清哪个是谁开的：在谁的组里就不能按 opener 算给别人，谁接管归谁。
    const unsure = browser.openFromPage(theirs.tabId, 'https://unsure.example/', mine.tabId, { others: [mine.tabId] });
    refused(await a.call('chrome_evaluate', { tabId: unsure, expression: '1' }), 'TAB_OUTSIDE_GROUP'); ok(await b.call('chrome_claim_tab', { tabId: unsure })); ok(await b.call('chrome_evaluate', { tabId: unsure, expression: '1' }));
    refused(await a.call('chrome_claim_tab', { tabId: unsure }), 'TAB_CLAIMED', /lab-pc/); ok(await b.call('chrome_close_tab', { tabId: unsure }));
    // 发起方是接管来的固定标签页，没进组：新标签页落在用户正看着的第一台的组里，还是算接管它的会话的，不用再接管。
    for (const [agent, other, name] of [[b, a, /lab-pc/], [a, b, /desk-pc/]] as const) {
      const pinned = await browser.chrome.tabs.create({ url: 'https://pinned.example/', active: false }); await browser.chrome.tabs.update(pinned.id, { pinned: true }); ok(await agent.call('chrome_claim_tab', { tabId: pinned.id })); ok(await agent.call('chrome_evaluate', { tabId: pinned.id, expression: '1' }));
      const strayed = browser.openFromPage(pinned.id, 'https://strayed.example/', mine.tabId); assert.equal(browser.tabs.get(strayed)!.groupId, mine.group!.groupId);
      refused(await other.call('chrome_evaluate', { tabId: strayed, expression: '1' }), 'TAB_OUTSIDE_GROUP'); ok(await agent.call('chrome_evaluate', { tabId: strayed, expression: '1' })); refused(await other.call('chrome_claim_tab', { tabId: strayed }), 'TAB_CLAIMED', name);
      const next = browser.openFromPage(strayed, 'https://next.example/', mine.tabId); refused(await other.call('chrome_evaluate', { tabId: next, expression: '1' }), 'TAB_OUTSIDE_GROUP'); ok(await agent.call('chrome_evaluate', { tabId: next, expression: '1' }));
      ok(await agent.call('chrome_release_tab', { tabId: pinned.id })); for (const tabId of [next, strayed, pinned.id]) await browser.chrome.tabs.remove(tabId);
    }
  });

  await t.test('旧版服务看不出标签页有人在用，照样接管：它写不了，原主人不受影响', async () => {
    const groups = away.service.groups as any, real = [groups.assertClaimable, groups.join];
    groups.assertClaimable = async () => {}; groups.join = async (...args: unknown[]) => { const { elsewhere, ...result } = await real[1].apply(groups, args); return result; };
    try {
      assert.equal(ok(await b.call('chrome_claim_tab', { tabId: mine.tabId })).group, undefined);
      ok(await a.call('chrome_evaluate', { tabId: mine.tabId, expression: '1' })); refused(await b.call('chrome_evaluate', { tabId: mine.tabId, expression: '1' }), 'TAB_CLAIMED', /desk-pc/); ok(await a.call('chrome_evaluate', { tabId: mine.tabId, expression: '1' }));
      ok(await b.call('chrome_release_tab', { tabId: mine.tabId }));
    } finally { [groups.assertClaimable, groups.join] = real; }
  });

  await t.test('一台的 Agent 碰不到另一台的管理页：读不了、开不了，列表里看不到地址', async () => {
    const tab = await browser.chrome.tabs.create({ url: `${addressOf(home)}/#overview`, active: false }), limited = away.service.state.authenticate(away.service.state.createClient('受限').token)!;
    const call = (name: string, args: Record<string, unknown> = {}) => away.service.invoke(name, { profileId, ...args }, 'limited-owner', limited) as Promise<any>;
    refused(await call('chrome_evaluate', { tabId: tab.id, expression: '1', readOnly: true }), 'ADMIN_PAGE_PROTECTED'); refused(await call('chrome_navigate', { tabId: tab.id, url: `${addressOf(home)}/` }), 'ADMIN_PAGE_PROTECTED');
    assert.equal(ok(await call('chrome_tabs')).items.find((item: any) => item.tabId === tab.id).url, '');
    // 标签页事件也一样：管理页地址可能带着一次性登录码，只有它自己的服务收得到。
    const urls = (service: Service) => service.service.broker.events(profileId, tab.id, 0).events.filter(event => event.method === 'tabs.created').map(event => event.params.url);
    await until(() => urls(home).length && urls(away).length, '两边都收到'); assert.deepEqual([urls(home), urls(away)], [[`${addressOf(home)}/#overview`], ['']]);
    await browser.chrome.tabs.remove(tab.id);
  });

  await t.test('页面里的事件只发给用过这个标签页的服务；标签页开关两边都知道', async () => {
    const seen = (service: Service, tabId: number, method: string) => service.service.broker.events(profileId, tabId, 0).events.filter(event => event.method === method).length;
    const tab = await open(a, 'https://events.example/'); ok(await a.call('chrome_evaluate', { tabId: tab.tabId, expression: '1' }));
    browser.on.debug.emit({ tabId: tab.tabId }, 'Runtime.consoleAPICalled', { type: 'log', args: [] });
    await until(() => seen(home, tab.tabId, 'Runtime.consoleAPICalled'), '自己的控制台事件');
    // 命令关掉了自己的标签页，也要告诉服务它结束了：弹窗协调的记录靠这个清。
    const finished: unknown[] = [], { broker } = home.service, { addEvent } = broker; broker.addEvent = function (...args) { if (args[2] === 'bridge.commandFinished') finished.push(args[1]); return addEvent.apply(this, args); };
    ok(await a.call('chrome_close_tab', { tabId: tab.tabId }));
    await until(() => seen(away, tab.tabId, 'tabs.removed') && seen(home, tab.tabId, 'tabs.removed'), '关标签页两边都收到');
    await until(() => finished.includes(tab.tabId), '命令结束'); broker.addEvent = addEvent;
    assert.equal(seen(away, tab.tabId, 'tabs.created') > 0, true); assert.equal(seen(away, tab.tabId, 'Runtime.consoleAPICalled'), 0, '别的电脑收不到页面里的事件');
  });

  await t.test('改名从一台改，另一台也跟着变', async () => {
    ok(await b.call('chrome_rename_profile', { label: '工作' }));
    await until(() => home.service.broker.listProfiles().find(item => item.id === profileId)?.label === '工作', '另一台的名称');
    assert.equal((browser.local.settings as any).label, '工作');
  });

  await t.test('一个服务断线：它的操作停下，另一个正在跑的不受影响；两分钟内它的标签页仍不能动，过后才放开', async () => {
    // 第二台的页面打开的、进不了组的标签页：它离线太久、被接管走以后，回来也不再算它的。
    const spare = browser.openFromPage(theirs.tabId, 'https://spare.example/', theirs.tabId, { pinned: true, groupId: -1 }); ok(await b.call('chrome_evaluate', { tabId: spare, expression: '1' })); await browser.chrome.tabs.update(spare, { pinned: false });
    const pending = new Map<number, (value: unknown) => void>();
    browser.hooks.command = (tabId, method, params) => method === 'Runtime.evaluate' && String(params.expression).includes('forever') ? new Promise(resolve => pending.set(tabId, resolve)) : undefined;
    // 批量的第二步在对方断线之后才开始：取消要是不分来源，它就会被连带停掉。
    const running = a.call('chrome_batch', { tabId: mine.tabId, steps: [{ operation: 'page.evaluate', args: { expression: '"forever-a"' } }, { operation: 'page.evaluate', args: { expression: '"second-step"' } }] }), dropped = b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '"forever-b"' });
    await until(() => pending.size === 2, '两边都在执行');
    const [socket] = [...away.service.broker.profiles.values()].map(item => item.socket); socket!.terminate();
    const lost = await dropped; assert.equal(lost.ok, false); assert.equal(lost.error.outcome, 'unknown', '断线时结果不明，不重放');
    pending.get(mine.tabId)!({ result: { value: 'done' } }); assert.match(JSON.stringify(ok(await running)), /done.*second-step/, '另一个服务的操作照常做完');
    pending.get(theirs.tabId)!({ result: { value: 'late' } }); browser.hooks.command = undefined;
    assert.equal(online(away), undefined); refused(await a.call('chrome_claim_tab', { tabId: theirs.tabId }), 'TAB_CLAIMED', /lab-pc/);
    const realNow = Date.now; Date.now = () => realNow() + 3 * 60_000;
    try { a.beat(); ok(await a.call('chrome_claim_tab', { tabId: theirs.tabId })); ok(await a.call('chrome_evaluate', { tabId: theirs.tabId, expression: '1' })); ok(await a.call('chrome_release_tab', { tabId: theirs.tabId })); ok(await a.call('chrome_claim_tab', { tabId: spare })); }
    finally { Date.now = realNow; }
    await connected(2);
    ok(await b.call('chrome_recover_tab', { tabId: theirs.tabId }));
    assert.equal(ok(await b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '3+4' })), 7, '重连后接着用原来的组');
    refused(await b.call('chrome_evaluate', { tabId: spare, expression: '1' }), 'TAB_OUTSIDE_GROUP', /desk-pc/); ok(await a.call('chrome_evaluate', { tabId: spare, expression: '1' })); ok(await a.call('chrome_close_tab', { tabId: spare }));
  });

  await t.test('摘要合并两台，每一项写明是哪台；读不到的一台单独说明', async () => {
    const summary = await message({ type: 'service.summary' });
    assert.equal(summary.profileId, profileId); assert.deepEqual(summary.unread, []);
    assert.deepEqual(new Set(summary.groups.map((item: any) => item.service)), new Set(['desk-pc', 'lab-pc'])); assert.deepEqual(Object.keys(summary.versions).sort(), [addressOf(home), addressOf(away)].sort());
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => String(input).startsWith(addressOf(away)) ? new Response('', { status: 500 }) : real(input, init)) as typeof fetch;
    try { const partial = await message({ type: 'service.summary' }); assert.deepEqual(partial.unread, ['lab-pc']); assert.deepEqual(partial.groups.map((item: any) => item.service), ['desk-pc']); }
    finally { globalThis.fetch = real; }
  });

  // 写命令派发前要核对归属，读组记录要等 Chrome 几次：这期间暂停、断开，命令要作废，不能等核对完再执行。
  const gated = () => {
    const get = browser.chrome.tabGroups.get; let release = () => {}, reached = false; const gate = new Promise<void>(resolve => { release = resolve; });
    browser.chrome.tabGroups.get = async id => { if (new Error().stack!.includes('claimWrite')) { reached = true; await gate; } return get(id); };
    return { reached: () => until(() => reached, '停在归属核对'), release: () => { browser.chrome.tabGroups.get = get; release(); } };
  };
  const ran = (mark: string) => browser.commands.some(command => command.method === 'Runtime.evaluate' && String(command.params.expression).includes(mark));

  await t.test('核对归属时暂停：命令作废，不执行，也不重新连上调试', async () => {
    const gate = gated(), pending = a.call('chrome_evaluate', { tabId: mine.tabId, expression: '"after-pause"' }); await gate.reached();
    assert.equal((await message({ type: 'settings.save', enabled: false })).saved, true); gate.release(); assert.equal((await pending).ok, false); await sleep(50);
    assert.equal(ran('after-pause'), false); assert.equal(browser.attached.size, 0);
    assert.equal((await message({ type: 'settings.save', enabled: true })).saved, true); await connected(2); ok(await a.call('chrome_recover_tab', { tabId: mine.tabId }));
  });

  await t.test('暂停停的是整个浏览器，两边都离线并知道原因；继续后都连回来', async () => {
    assert.equal((await message({ type: 'settings.save', enabled: false })).saved, true);
    await until(() => !online(home) && !online(away), '两边都断开'); assert.equal(browser.attached.size, 0, '调试全部释放');
    for (const service of [home, away]) assert.match(JSON.stringify(service.service.broker.listProfiles()) + JSON.stringify((await service.service.invoke('chrome_tabs', { profileId }, 'plain')).error), /暂停/);
    assert.equal((await message({ type: 'settings.save', enabled: true })).saved, true);
    await connected(2);
    // 这时两台报的机器名一样（都是 lab-pc）：名字后面带上地址，分得清。
    assert.deepEqual((await services()).map(item => item.name), [`lab-pc · 127.0.0.1:${home.config.port}`, `lab-pc · 127.0.0.1:${away.config.port}`]);
  });

  await t.test('同一台再粘一次配对码是换新配对，不多出一条；别的浏览器的配对码不收', async () => {
    const other = await code(away, { label: '别的', profileId: randomUUID() });
    assert.match((await message({ type: 'service.add', connectionCode: other })).error, /另一个浏览器/);
    assert.match((await message({ type: 'service.add', connectionCode: 'nonsense' })).error, /配对码/);
    const before = (browser.local.settings as any).others[0].pairingId;
    for (const id of away.pairings.list().filter(item => item.profileId === profileId).map(item => item.id)) await fetch(`${addressOf(away)}/browser-pairings/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + away.config.token } });
    await until(async () => (await services())[1]!.status.state === 'error', '撤销后显示原因');
    assert.equal((await message({ type: 'service.add', connectionCode: await code(away) })).saved, true);
    await connected(2);
    const { others } = browser.local.settings as any; assert.equal(others.length, 1); assert.notEqual(others[0].pairingId, before);
  });

  await t.test('别的电脑的 127.0.0.1 配对码：本机的服务不认或连不上，就什么都不改，原来的连接不断', async () => {
    const foreign = await direct(), data = JSON.parse(Buffer.from((await code(foreign)).slice(11), 'base64url').toString()); await foreign.cleanup();
    const at = (serviceUrl: string) => 'sf-connect:' + Buffer.from(JSON.stringify({ ...data, serviceUrl })).toString('base64url');
    const before = structuredClone(browser.local.settings), links = [online(home), online(away)];
    for (const [serviceUrl, reason] of [[addressOf(home), '本机的服务不认这个配对码'], [addressOf(foreign), '连不上本机的服务']] as const) for (const type of ['service.add', 'settings.save'])
      assert.match((await message({ type, connectionCode: at(serviceUrl) })).error, new RegExp(reason + '。在别的电脑生成的，先在那台运行 saltedfish install --host'));
    assert.deepEqual(browser.local.settings, before); assert.deepEqual([online(home), online(away)], links); await connected(2);
  });

  await t.test('只动主服务的连接设置：主服务重连，别的电脑正在做的不停', async () => {
    let finish: ((value: unknown) => void) | undefined; const [before, other] = [online(home), online(away)];
    browser.hooks.command = (_tabId, method, params) => method === 'Runtime.evaluate' && String(params.expression).includes('long-b') ? new Promise(resolve => { finish = resolve; }) : undefined;
    const running = b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '"long-b"' }); await until(() => finish, '正在执行');
    assert.equal((await message({ type: 'settings.save', serviceUrl: addressOf(home) })).saved, true); await until(() => online(home) && online(home) !== before, '主服务重连'); await connected(2);
    browser.hooks.command = undefined; finish!({ result: { value: 'kept' } }); assert.equal(ok(await running), 'kept'); assert.equal(online(away), other);
  });

  // 同一个服务换了 IP 或改用别的名字访问：在管理页重新生成配对码，粘到“连接设置”里。
  const moveTo = async (service: Service, serviceUrl: string) => {
    for (const { id } of service.pairings.list()) await fetch(`${addressOf(service)}/browser-pairings/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + service.config.token } });
    const data = JSON.parse(Buffer.from((await code(service)).slice(11), 'base64url').toString());
    const reply = await message({ type: 'settings.save', connectionCode: 'sf-connect:' + Buffer.from(JSON.stringify({ ...data, serviceUrl })).toString('base64url') }); assert.equal(reply.saved, true, JSON.stringify(reply));
  };

  await t.test('连着两台时主服务换了地址：标签组还在，页面里的事件接着收得到', async () => {
    ok(await a.call('chrome_evaluate', { tabId: mine.tabId, expression: '1' })); const seen = () => home.service.broker.events(profileId, mine.tabId, 0).events.filter(event => event.method === 'Runtime.consoleAPICalled').length;
    for (const serviceUrl of [`http://localhost:${home.config.port}`, addressOf(home)]) {
      await moveTo(home, serviceUrl); await connected(2); assert.deepEqual((await services()).map(item => item.address), [serviceUrl, addressOf(away)]); assert.equal(browser.tabs.get(mine.tabId)!.groupId, mine.group!.groupId);
      const before = seen(); browser.on.debug.emit({ tabId: mine.tabId }, 'Runtime.consoleAPICalled', { type: 'log', args: [] }); await until(() => seen() > before, '换地址后的控制台事件');
    }
  });

  await t.test('断开一个服务：它的组解散、标签页留着，另一边照常；最后一个不能断开', async () => {
    const tab = browser.tabs.get(theirs.tabId)!; assert.equal(tab.groupId, theirs.group!.groupId);
    ok(await b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '1' })); assert.ok(browser.attached.has(theirs.tabId));
    assert.match((await message({ type: 'service.remove', serviceUrl: 'http://127.0.0.1:1' })).error, /没有连着/);
    const gate = gated(), pending = b.call('chrome_evaluate', { tabId: theirs.tabId, expression: '"after-leave"' }); await gate.reached();
    assert.deepEqual(await message({ type: 'service.remove', serviceUrl: addressOf(away) }), { removed: true }); gate.release();
    assert.equal((await pending).ok, false); await sleep(50); assert.equal(ran('after-leave'), false, '断开时还在核对的命令不再执行');
    await until(() => !online(away), '那边看到浏览器离线');
    assert.equal(browser.tabs.get(theirs.tabId)!.groupId, -1); assert.equal(browser.attached.has(theirs.tabId), false, '只有它用过的标签页断开调试');
    assert.equal(ok(await a.call('chrome_evaluate', { tabId: mine.tabId, expression: '5+5' })), 10); assert.equal(browser.tabs.get(mine.tabId)!.groupId, mine.group!.groupId);
    ok(await a.call('chrome_claim_tab', { tabId: theirs.tabId }));
    assert.match((await message({ type: 'service.remove', serviceUrl: addressOf(home) })).error, /只剩这一个服务，不能断开/);
  });

  await t.test('断开最先配对的那个：剩下的顶上来，后面的设置照旧能用', async () => {
    for (const id of away.pairings.list().map(item => item.id)) await fetch(`${addressOf(away)}/browser-pairings/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + away.config.token } });
    assert.equal((await message({ type: 'service.add', connectionCode: await code(away) })).saved, true); await connected(2);
    const kept = await open(b, 'https://kept.example/');
    assert.deepEqual(await message({ type: 'service.remove', serviceUrl: addressOf(home) }), { removed: true });
    await until(() => !online(home), '第一个离线'); assert.deepEqual((await services()).map(item => [item.address, item.primary]), [[addressOf(away), true]]);
    assert.equal(ok(await b.call('chrome_evaluate', { tabId: kept.tabId, expression: '6+6' })), 12); assert.equal(browser.tabs.get(kept.tabId)!.groupId, kept.group!.groupId, '留下的服务的组不动');
    assert.equal((await away.service.groups.list(profileId)).length, 1);
    assert.equal(browser.tabs.get(mine.tabId)!.groupId, -1, '断开的那个服务的组解散');
  });

  await t.test('同一个服务换了地址：用新配对码接上，标签组还在，会话接着用', async () => {
    const kept = (await away.service.groups.list(profileId))[0]!, tabId = kept.tabs[0]!.tabId, moved = `http://localhost:${away.config.port}`;
    await moveTo(away, moved); await connected(1);
    assert.equal((await services())[0]!.address, moved); assert.equal(browser.tabs.get(tabId)!.groupId, kept.groupId); assert.equal((await away.service.groups.list(profileId))[0]!.groupId, kept.groupId);
    assert.equal(ok(await b.call('chrome_evaluate', { tabId, expression: '8+8' })), 16);
  });

  await t.test('重建身份：所有服务的配对一起作废，标签组解散，要重新配对', async () => {
    const other = await direct(); // 连上又关掉的那台也要一起清掉
    assert.equal((await message({ type: 'service.add', connectionCode: await code(other) })).saved, true); assert.equal((await services()).length, 2); await other.cleanup();
    await until(async () => !(await message({ type: 'settings.get' })).activities.length, '没有在途操作');
    const reply = await message({ type: 'settings.save', resetIdentity: true, expectedProfileId: profileId }); assert.equal(reply.saved, true, JSON.stringify(reply));
    await until(() => !online(away), '离线'); const saved = browser.local.settings as any;
    assert.notEqual(saved.profileId, profileId); assert.equal(saved.token, ''); assert.equal(saved.others, undefined); assert.equal(browser.groups.size, 0, '没人对账的组都解散');
    assert.equal((await message({ type: 'settings.get' })).status.state, 'unpaired');
    assert.match((await message({ type: 'service.add', connectionCode: await code(away) })).error, /先连上第一个服务/);
  });
});
