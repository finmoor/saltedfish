import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, fakeProfile } from './helpers.js';
import { BrowserError, NOT_DISPATCHED, type WireCommand } from '../src/shared.js';

// 页面忙得没反应时，动作还没发出去就算未派发：标签页照常可写，可以直接再试。
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hung = () => new BrowserError('OPERATION_HUNG', '操作到期仍未结束。', { phase: 'execution', outcome: 'unknown' });
async function setup(t: { after(fn: () => unknown): void }, handler: (command: WireCommand) => unknown) {
  const f = await fixture(); t.after(() => f.cleanup());
  const sent: WireCommand[] = [];
  const profile = await fakeProfile(f.config, 'A', command => { sent.push(command); return handler(command); });
  const click = (timeoutMs = 12000) => f.service.invoke('chrome_action', { profileId: profile.id, tabId: 3, action: 'click', selector: '#go', timeoutMs }, 'agent');
  const steps = () => sent.splice(0).map(command => command.operation === 'page.cdp' ? `focus:${(command.args.params as { enabled: boolean }).enabled}` : command.operation);
  const clean = () => assert.deepEqual([f.service.broker.stats().quarantinedTabs, f.service.state.protection().unknown], [0, 0], '没有待核查记录');
  return { f, profile, sent, click, steps, clean };
}

test('动作之前的准备就没回应：动作没发出，算未派发；不再去收尾，时限跟着动作的走', async t => {
  let stuck = true;
  const h = await setup(t, command => { if (stuck && command.operation === 'page.cdp') throw hung(); return { clicked: true }; });
  const failed = await h.click();
  assert.equal(failed.error?.code, 'OPERATION_HUNG'); assert.equal(failed.error?.outcome, 'not_dispatched', JSON.stringify(failed.error)); assert.match(failed.error!.message, /动作没有发出/);
  assert.equal(h.sent[0]!.timeoutMs, 12000); assert.deepEqual(h.steps(), ['focus:true']); h.clean();
  stuck = false;
  assert.equal((await h.click()).ok, true, '直接再试就行'); assert.deepEqual(h.steps(), ['focus:true', 'page.action', 'focus:false']);
});

test('准备等了一阵才好：从动作的时限里扣，至少留 5 秒；没怎么等的不动', async t => {
  let wait = 0;
  const h = await setup(t, async command => { if (command.operation === 'page.cdp' && (command.args.params as { enabled: boolean }).enabled) await sleep(wait); return { clicked: true }; });
  const given = async (timeoutMs: number) => { assert.equal((await h.click(timeoutMs)).ok, true); return h.sent.splice(0).find(command => command.operation === 'page.action')!.timeoutMs!; };
  assert.equal(await given(12000), 12000);
  wait = 1300;
  const left = await given(12000); assert.ok(left <= 10700 && left >= 9000, String(left));
  assert.equal(await given(5500), 5000);
  assert.equal(await given(2000), 2000, '本来就短的不加长');
});

test('动作自己卡住：结果照扩展说的算，调试已经断开，不再去关焦点模拟', async t => {
  let outcome: 'unknown' | 'not_dispatched' = 'not_dispatched';
  const h = await setup(t, command => { if (command.operation === 'page.action') throw new BrowserError('OPERATION_HUNG', '卡住', outcome === 'unknown' ? { phase: 'execution', outcome } : NOT_DISPATCHED); return {}; });
  assert.equal((await h.click()).error?.outcome, 'not_dispatched'); assert.deepEqual(h.steps(), ['focus:true', 'page.action']); h.clean();
  outcome = 'unknown';
  assert.equal((await h.click()).error?.outcome, 'unknown'); assert.deepEqual(h.steps(), ['focus:true', 'page.action']);
  assert.equal((await h.click()).error?.code, 'RESULT_UNKNOWN', '真的不明才暂停写入');
});

test('批量卡住：交回做完的步骤，按卡住那一步有没有发出归类', async t => {
  const h = await setup(t, command => command.operation === 'page.batch' ? { completed: false, failedIndex: 1, results: [{ index: 0, operation: 'page.evaluate', result: 1 }], error: { code: 'OPERATION_HUNG', message: '卡住', ...NOT_DISPATCHED } } : {});
  const result = await h.f.service.invoke('chrome_batch', { profileId: h.profile.id, tabId: 3, steps: [{ operation: 'page.evaluate', args: { expression: '1' } }, { operation: 'page.action', args: { action: 'click', selector: '#go' } }] }, 'agent');
  assert.equal(result.error?.code, 'BATCH_FAILED'); assert.equal(result.error?.outcome, 'not_dispatched'); assert.equal((result.data as { failedIndex: number }).failedIndex, 1); assert.equal((result.data as { results: unknown[] }).results.length, 1);
  assert.deepEqual(h.steps(), ['focus:true', 'page.batch']); h.clean();
});

test('扩展到期后还要收尾才回话：等它说完，不抢先报结果未知', async t => {
  const h = await setup(t, async command => { if (command.operation === 'page.evaluate') { await sleep(command.timeoutMs! + 1400); throw new BrowserError('OPERATION_HUNG', '没动过页面', NOT_DISPATCHED); } return {}; });
  const result = await h.f.service.invoke('chrome_evaluate', { profileId: h.profile.id, tabId: 3, expression: '1', timeoutMs: 200 }, 'agent');
  assert.equal(result.error?.code, 'OPERATION_HUNG', JSON.stringify(result.error)); assert.equal(result.error?.outcome, 'not_dispatched'); h.clean();
});
