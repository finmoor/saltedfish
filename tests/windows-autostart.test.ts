import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { windowsSystemFile } from '../src/background-launch.js';
import { defaultWindowsAutostart, disableWindowsAutostart, enableWindowsAutostart, windowsAutostartState, windowsRecoveryOn, windowsRun, windowsRunLine, windowsTask, windowsTaskLine, type WindowsRun, type WindowsRunEntry } from '../src/windows-autostart.js';
import { testDirectory } from './helpers.js';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
type Fake = { entry: WindowsRunEntry; writes: (string | undefined)[]; host: WindowsRun };
function fakeEntry(): Fake {
  const entry: WindowsRunEntry = { disabled: false }, writes: (string | undefined)[] = [];
  return { entry, writes, host: { read: async () => ({ ...entry }), write: async line => { writes.push(line); entry.disabled = false; if (line) entry.line = line; else delete entry.line; } } };
}
async function fixture(run: (context: { home: string; entry: WindowsRunEntry; fake: WindowsRun; writes: (string | undefined)[]; task: Fake; host: { run: WindowsRun; task: WindowsRun; node: string } }) => Promise<void>) {
  const temp = await testDirectory(), { entry, writes, host: fake } = fakeEntry(), task = fakeEntry();
  try { await run({ home: temp.directory, entry, fake, writes, task, host: { run: fake, task: task.host, node: NODE } }); } finally { await temp.cleanup(); }
}

test('启动项经 conhost 无窗口运行固定 launcher', () => {
  const line = windowsRunLine('C:\\a b', NODE);
  assert.match(line, /^"[^"]*conhost\.exe" --headless "C:\\Program Files\\nodejs\\node\.exe" "[^"]*launcher\.mjs" autostart run$/);
});

test('开启、再开启、换 Node、关闭', () => fixture(async ({ home, entry, fake, writes, task, host }) => {
  assert.equal(await windowsAutostartState(home, fake), 'off');
  await enableWindowsAutostart(home, host); await enableWindowsAutostart(home, host);
  assert.equal(writes.length, 1, '一样就不重写'); assert.equal(await windowsAutostartState(home, fake), 'on');
  await enableWindowsAutostart(home, { ...host, node: 'D:\\node.exe' }); assert.ok(entry.line!.includes('D:\\node.exe'));
  assert.equal(task.entry.line, windowsTaskLine(home, 'D:\\node.exe'), '计划任务跟着换 Node'); assert.equal(await windowsRecoveryOn(home, task.host), true);
  await disableWindowsAutostart(home, host); assert.equal(task.entry.line, undefined); assert.equal(await windowsRecoveryOn(home, task.host), false); assert.equal(entry.line, undefined); assert.equal(await windowsAutostartState(home, fake), 'off');
}));

test('默认开启不违背用户的选择：命令关过、任务管理器关过都不再打开', () => fixture(async ({ home, entry, fake, writes, task, host }) => {
  assert.equal(await defaultWindowsAutostart(home, host), 'on');
  entry.disabled = true; writes.length = 0;
  assert.equal(await windowsAutostartState(home, fake), 'off'); assert.equal(await defaultWindowsAutostart(home, host), 'off');
  await disableWindowsAutostart(home, host); writes.length = 0;
  assert.equal(await defaultWindowsAutostart(home, host), 'off'); assert.deepEqual(writes, []);
  await enableWindowsAutostart(home, host); assert.equal(await defaultWindowsAutostart(home, host), 'on', '自己再打开后恢复默认');
}));

test('别的安装的启动项不改；太长的不写', () => fixture(async ({ home, entry, fake, writes, task, host }) => {
  entry.line = windowsRunLine('C:\\other', NODE);
  assert.equal(await windowsAutostartState(home, fake), 'other'); assert.equal(await defaultWindowsAutostart(home, host), 'other');
  await assert.rejects(enableWindowsAutostart(home, host), /另一个安装/); await assert.rejects(disableWindowsAutostart(home, host), /另一个安装/);
  delete entry.line;
  await assert.rejects(enableWindowsAutostart(path.join(home, 'x'.repeat(260)), host), /路径太长/); assert.deepEqual(writes, []);
}));

test('计划任务：升级不动用户禁用的，autostart on 重新启用；建不了、属于别的安装时只提醒', () => fixture(async ({ home, fake, task, host }) => {
  await enableWindowsAutostart(home, host); task.entry.disabled = true; task.writes.length = 0;
  assert.equal(await defaultWindowsAutostart(home, host), 'on'); assert.deepEqual(task.writes, []); assert.equal(await windowsRecoveryOn(home, task.host), false);
  assert.equal(await enableWindowsAutostart(home, host), undefined); assert.equal(await windowsRecoveryOn(home, task.host), true);
  const other = windowsTaskLine('C:\\other', NODE); task.entry.line = other; task.writes.length = 0;
  assert.match((await enableWindowsAutostart(home, host))!, /另一个安装/); await disableWindowsAutostart(home, host); assert.equal(task.entry.line, other); assert.deepEqual(task.writes, []);
  const messages: string[] = [], blocked = { ...host, task: { read: async () => { throw new Error('denied'); }, write: async () => {} } };
  await enableWindowsAutostart(home, blocked); messages.length = 0;
  assert.equal(await defaultWindowsAutostart(home, blocked, message => messages.push(message)), 'on'); assert.match(messages.join(), /没能创建计划任务/);
  assert.equal(await windowsAutostartState(home, fake), 'on', '任务建不了不影响开机启动');
}));

test('真实计划任务：中文路径读回一致，每 3 分钟一次，电池供电也运行，能删掉', { skip: process.platform !== 'win32' }, async t => {
  const id = randomBytes(16).toString('hex'), previous = process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT, name = `SaltedFish-Test-${id}`;
  process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT = `HKCU\\Software\\SaltedFish\\Tests\\Autostart_${id}`;
  const task = windowsTask(), query = () => promisify(execFile)(windowsSystemFile('schtasks.exe'), ['/Query', '/TN', name, '/XML'], { windowsHide: true });
  t.after(async () => { await task.write().catch(() => {}); if (previous === undefined) delete process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT; else process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT = previous; });
  assert.deepEqual(await task.read(), { disabled: false });
  // 路径不存在，到点触发了也只会失败，不会碰真实安装。
  const line = windowsTaskLine('C:\\用户 & 咸鱼', NODE);
  await task.write(line); assert.deepEqual(await task.read(), { line, disabled: false });
  const xml = (await query()).stdout;
  assert.match(xml, /<Interval>PT3M<\/Interval>/); assert.doesNotMatch(xml, /<Duration>/); assert.match(xml, /<DisallowStartIfOnBatteries>false</); assert.match(xml, /<LogonType>InteractiveToken</);
  await promisify(execFile)(windowsSystemFile('schtasks.exe'), ['/Change', '/TN', name, '/DISABLE'], { windowsHide: true });
  assert.deepEqual(await task.read(), { line, disabled: true });
  await task.write(line); assert.equal((await task.read()).disabled, false);
  await task.write(); assert.deepEqual(await task.read(), { disabled: false }); await assert.rejects(query());
});

test('真实注册表：中文路径读回一致，任务管理器的开关认得', { skip: process.platform !== 'win32' }, async t => {
  const root = `HKCU\\Software\\SaltedFish\\Tests\\Autostart_${randomBytes(16).toString('hex')}`, reg = (...args: string[]) => promisify(execFile)(windowsSystemFile('reg.exe'), args, { windowsHide: true });
  const previous = process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT; process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT = root;
  const temp = await testDirectory();
  t.after(async () => { if (previous === undefined) delete process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT; else process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT = previous; await reg('delete', root, '/f').catch(() => {}); await temp.cleanup(); });
  const run = windowsRun(), line = windowsRunLine('C:\\用户\\咸鱼', NODE);
  assert.deepEqual(await run.read(), { disabled: false });
  await run.write(line); assert.deepEqual(await run.read(), { line, disabled: false });
  await reg('add', `${root}\\Approved`, '/v', 'SaltedFish', '/t', 'REG_BINARY', '/d', '030000000000000000000000', '/f');
  assert.deepEqual(await run.read(), { line, disabled: true });
  await run.write(line); assert.deepEqual(await run.read(), { line, disabled: false }, '重新开启会清掉任务管理器里的关闭');
  await run.write(); assert.deepEqual(await run.read(), { disabled: false });
  await assert.rejects(access(path.join(temp.directory, 'autostart.off')));
});
