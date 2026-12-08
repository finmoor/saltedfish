import test from 'node:test';
import assert from 'node:assert/strict';
import { unifiedFixture, fixture, fakeProfile } from './helpers.js';
import { BrowserError, NOT_DISPATCHED, type WireCommand } from '../src/shared.js';

// Chrome 的调试提示条跨配置共用、按文字去重：同一个 Chrome 里两份同名、扩展 ID 不同的 SaltedFish 同时调试，后连上的一方被 Chrome 断开。
// 扩展把这种断开报成 DEBUGGER_CONFLICT（extension/executor.ts）；服务按握手带的扩展 ID 认出是哪几个配置，告诉 Agent 和管理页。

const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const here = process.platform === 'win32' ? windows : process.platform === 'darwin' ? mac : linux;
const elsewhere = process.platform === 'win32' ? linux : windows;
const FOLDER_A = 'a'.repeat(32), FOLDER_B = 'b'.repeat(32), FOLDER_C = 'c'.repeat(32);
type Listed = { id: string; extensionId?: string; extensionConflict?: string };

test('chrome_profiles：同机在线、扩展 ID 不同的配置互相带 extensionConflict；同一份扩展、别的电脑、没报扩展 ID 的不算', async t => {
  const f = await unifiedFixture(); t.after(() => f.cleanup());
  const conflict = () => { throw new BrowserError('DEBUGGER_CONFLICT', 'Chrome 刚连上这个标签页的调试就断开了。', NOT_DISPATCHED); };
  const office = await fakeProfile(f.service.config, '工作', undefined, undefined, { userAgent: here, extensionId: FOLDER_A });
  const spare = await fakeProfile(f.service.config, '备用', undefined, undefined, { userAgent: here, extensionId: FOLDER_A });
  const personal = await fakeProfile(f.service.config, '个人', (command: WireCommand) => command.operation === 'page.evaluate' ? conflict() : {}, undefined, { userAgent: here, extensionId: FOLDER_B });
  const remote = await fakeProfile(f.service.config, '别的电脑', undefined, undefined, { userAgent: elsewhere, extensionId: FOLDER_C });
  const old = await fakeProfile(f.service.config, '旧扩展', undefined, undefined, { userAgent: here });
  t.after(() => { for (const profile of [office, spare, personal, remote, old]) profile.socket.close(); });

  const listed = await f.service.invoke('chrome_profiles', {}, 'admin');
  assert.equal(listed.ok, true, JSON.stringify(listed.error));
  const byId = new Map((listed.data as { profiles: Listed[] }).profiles.map(profile => [profile.id, profile]));
  assert.equal(byId.get(office.id)!.extensionId, FOLDER_A, '服务记下了握手带的扩展 ID');
  assert.match(byId.get(personal.id)!.extensionConflict!, /和“工作”、“备用”装的不是同一份 SaltedFish 扩展.*同一个文件夹加载/);
  assert.match(byId.get(office.id)!.extensionConflict!, /和“个人”装的不是同一份/);
  assert.doesNotMatch(byId.get(office.id)!.extensionConflict!, /备用/, '同一份扩展不算冲突');
  assert.doesNotMatch(byId.get(personal.id)!.extensionConflict!, /别的电脑/, '别的电脑上的浏览器不在同一个 Chrome 里');
  assert.equal(byId.get(remote.id)!.extensionConflict, undefined);
  assert.equal(byId.get(old.id)!.extensionConflict, undefined, '旧扩展不报扩展 ID，认不出就不提示');
  assert.match((listed.data as { note: string }).note, /extensionConflict/);

  // 冲突报错时服务补上是哪几个配置；受限客户端只看得到自己获准使用的配置的名字。
  const failed = await f.service.invoke('chrome_evaluate', { profileId: personal.id, tabId: 7, expression: '1' }, 'admin');
  assert.equal(failed.error?.code, 'DEBUGGER_CONFLICT');
  assert.equal(failed.error?.outcome, 'not_dispatched');
  assert.match(failed.error!.message, /刚连上.*扩展 ID 和它不同、现在在线的：“工作”、“备用”。$/);
  const restricted = f.service.state.authenticate(f.service.state.createClient('只用个人', [personal.id, office.id]).token)!;
  const limited = await f.service.invoke('chrome_evaluate', { profileId: personal.id, tabId: 7, expression: '1' }, 'restricted', restricted);
  assert.match(limited.error!.message, /现在在线的：“工作”、别的 Chrome 配置。$/);
  assert.doesNotMatch(limited.error!.message, /备用/);
  const visible = await f.service.invoke('chrome_profiles', {}, 'restricted', restricted);
  const mine = (visible.data as { profiles: Listed[] }).profiles.find(profile => profile.id === personal.id)!;
  assert.match(mine.extensionConflict!, /和“工作”、别的 Chrome 配置装的不是同一份/);
});

test('握手里格式不对的扩展 ID 拒绝连接', async t => {
  const f = await fixture(); t.after(() => f.cleanup());
  const bad = await fakeProfile(f.service.config, '坏 ID', undefined, undefined, { extensionId: 'not-an-extension-id' }); t.after(() => bad.socket.close());
  assert.notEqual(bad.handshake.type, 'ready');
  const good = await fakeProfile(f.service.config, '好 ID', undefined, undefined, { extensionId: 'p'.repeat(32) }); t.after(() => good.socket.close());
  assert.equal(good.handshake.type, 'ready');
});
