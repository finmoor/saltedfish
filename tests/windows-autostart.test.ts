import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { windowsSystemFile } from '../src/background-launch.js';
import { defaultWindowsAutostart, disableWindowsAutostart, enableWindowsAutostart, windowsAutostartState, windowsRun, windowsRunLine, type WindowsRun, type WindowsRunEntry } from '../src/windows-autostart.js';
import { testDirectory } from './helpers.js';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
async function fixture(run: (context: { home: string; entry: WindowsRunEntry; fake: WindowsRun; writes: (string | undefined)[] }) => Promise<void>) {
  const temp = await testDirectory(), entry: WindowsRunEntry = { disabled: false }, writes: (string | undefined)[] = [];
  const fake: WindowsRun = { read: async () => ({ ...entry }), write: async line => { writes.push(line); entry.disabled = false; if (line) entry.line = line; else delete entry.line; } };
  try { await run({ home: temp.directory, entry, fake, writes }); } finally { await temp.cleanup(); }
}

test('启动项经 conhost 无窗口运行固定 launcher', () => {
  const line = windowsRunLine('C:\\a b', NODE);
  assert.match(line, /^"[^"]*conhost\.exe" --headless "C:\\Program Files\\nodejs\\node\.exe" "[^"]*launcher\.mjs" autostart run$/);
});

test('开启、再开启、换 Node、关闭', () => fixture(async ({ home, entry, fake, writes }) => {
  assert.equal(await windowsAutostartState(home, fake), 'off');
  await enableWindowsAutostart(home, fake, NODE); await enableWindowsAutostart(home, fake, NODE);
  assert.equal(writes.length, 1, '一样就不重写'); assert.equal(await windowsAutostartState(home, fake), 'on');
  await enableWindowsAutostart(home, fake, 'D:\\node.exe'); assert.ok(entry.line!.includes('D:\\node.exe'));
  await disableWindowsAutostart(home, fake); assert.equal(entry.line, undefined); assert.equal(await windowsAutostartState(home, fake), 'off');
}));

test('默认开启不违背用户的选择：命令关过、任务管理器关过都不再打开', () => fixture(async ({ home, entry, fake, writes }) => {
  assert.equal(await defaultWindowsAutostart(home, fake, NODE), 'on');
  entry.disabled = true; writes.length = 0;
  assert.equal(await windowsAutostartState(home, fake), 'off'); assert.equal(await defaultWindowsAutostart(home, fake, NODE), 'off');
  await disableWindowsAutostart(home, fake); writes.length = 0;
  assert.equal(await defaultWindowsAutostart(home, fake, NODE), 'off'); assert.deepEqual(writes, []);
  await enableWindowsAutostart(home, fake, NODE); assert.equal(await defaultWindowsAutostart(home, fake, NODE), 'on', '自己再打开后恢复默认');
}));

test('别的安装的启动项不改；太长的不写', () => fixture(async ({ home, entry, fake, writes }) => {
  entry.line = windowsRunLine('C:\\other', NODE);
  assert.equal(await windowsAutostartState(home, fake), 'other'); assert.equal(await defaultWindowsAutostart(home, fake, NODE), 'other');
  await assert.rejects(enableWindowsAutostart(home, fake, NODE), /另一个安装/); await assert.rejects(disableWindowsAutostart(home, fake), /另一个安装/);
  delete entry.line;
  await assert.rejects(enableWindowsAutostart(path.join(home, 'x'.repeat(260)), fake, NODE), /路径太长/); assert.deepEqual(writes, []);
}));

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
