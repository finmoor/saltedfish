import test from 'node:test';
import assert from 'node:assert/strict';
import { loadMark, starvedHint } from '../src/host-load.js';
import { fixture, fakeProfile } from './helpers.js';
import type { WireCommand } from '../src/shared.js';
import { REPLY_GRACE_MS } from '../src/broker.js';

const mark = (at: number, busy: number, total: number) => ({ at, busy, total });

test('CPU 占满时，超时类报错带上占用和启动参数；其他错误、占用不高、时间太短都不带', () => {
  const since = mark(0, 1000, 2000);
  const full = starvedHint('OPERATION_HUNG', since, mark(30000, 1000 + 970, 2000 + 1000));
  assert.match(full, /97%/); assert.match(full, /--disable-renderer-backgrounding/);
  for (const code of ['COMMAND_TIMEOUT', 'SCRIPT_TIMEOUT', 'WAIT_TIMEOUT']) assert.ok(starvedHint(code, since, mark(30000, 1970, 3000)), code);
  assert.equal(starvedHint('ELEMENT_NOT_FOUND', since, mark(30000, 1970, 3000)), '');
  assert.equal(starvedHint(undefined, since, mark(30000, 1970, 3000)), '');
  assert.equal(starvedHint('OPERATION_HUNG', since, mark(30000, 1000 + 890, 3000)), '', '89% 不算占满');
  assert.equal(starvedHint('OPERATION_HUNG', since, mark(500, 1970, 3000)), '', '半秒的采样说明不了什么');
  assert.equal(starvedHint('OPERATION_HUNG', since, mark(30000, 1000, 2000)), '', '读不到变化');
});

test('真实采样：忙的部分不超过总量，随时间增长', async () => {
  const before = loadMark(); await new Promise(resolve => setTimeout(resolve, 120)); const after = loadMark();
  assert.ok(before.busy > 0 && before.busy <= before.total); assert.ok(after.total > before.total && after.busy >= before.busy);
});

test('只有和服务同一台电脑的浏览器才带这句；成功的结果不受影响', async t => {
  const f = await fixture(); t.after(() => f.cleanup());
  const answer = async (command: WireCommand) => { if (command.args.expression === 'hang()') await new Promise(resolve => setTimeout(resolve, REPLY_GRACE_MS + 500)); return 1; };
  const profile = await fakeProfile(f.config, 'A', answer), info = f.service.broker.profiles.get(profile.id)!.info;
  // 每次读数都多过 40 秒、CPU 全满。
  let reads = 0; (f.service as unknown as { loadMark: () => ReturnType<typeof loadMark> }).loadMark = () => { reads++; return mark(reads * 40000, reads * 1000, reads * 1000); };
  const run = async (expression: string, tabId: number) => f.service.invoke('chrome_evaluate', { profileId: profile.id, tabId, expression, timeoutMs: 100 }, 'agent');
  info.sameMachine = false;
  const remote = await run('hang()', 1); assert.equal(remote.error?.code, 'COMMAND_TIMEOUT'); assert.doesNotMatch(remote.error!.message, /CPU/);
  info.sameMachine = true;
  const local = await run('hang()', 2); assert.equal(local.error?.code, 'COMMAND_TIMEOUT'); assert.equal(local.error?.outcome, 'unknown'); assert.match(local.error!.message, /CPU 占满了（100%）/);
  assert.equal((await run('1', 3)).ok, true);
});
