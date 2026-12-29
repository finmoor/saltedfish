import { execFile } from 'node:child_process';
import { access, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { windowsSystemFile } from './background-launch.js';

// Windows 登录后拉一次服务：当前用户的 Run 项。开着它，客户端才走 HTTP（client-setup.ts）；没开就用 launcher 按需拉起。
export interface WindowsRunEntry { line?: string; disabled: boolean }
export interface WindowsRun { read(): Promise<WindowsRunEntry>; write(line?: string): Promise<void> }
const CURRENT_VERSION = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
const testRoot = /^HKCU\\Software\\SaltedFish\\Tests\\Autostart_[a-f0-9]{32}$/;
function registryKeys(root = process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT) {
  if (!root) return { run: `${CURRENT_VERSION}\\Run`, approved: `${CURRENT_VERSION}\\Explorer\\StartupApproved\\Run` };
  if (!testRoot.test(root)) throw new Error('开机启动的测试注册表根无效。');
  return { run: `${root}\\Run`, approved: `${root}\\Approved` };
}
// StartupApproved 是任务管理器“启动应用”的开关，首字节为奇数表示用户关掉了。参数走环境变量，不拼进脚本。
const SCRIPT = String.raw`
$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$cu=[Microsoft.Win32.Registry]::CurrentUser;$name='SaltedFish'
if($env:SALTEDFISH_RUN_ACTION -eq 'read'){
  $line=$null;$flag=$null
  $key=$cu.OpenSubKey($env:SALTEDFISH_RUN_KEY);if($key){$line=$key.GetValue($name);$key.Dispose()}
  $key=$cu.OpenSubKey($env:SALTEDFISH_RUN_APPROVED);if($key){$flag=$key.GetValue($name);$key.Dispose()}
  [Console]::Write((@{line=$line;disabled=($flag -is [byte[]] -and $flag.Length -gt 0 -and ($flag[0] -band 1) -eq 1)}|ConvertTo-Json -Compress));exit
}
$key=$cu.OpenSubKey($env:SALTEDFISH_RUN_APPROVED,$true);if($key){$key.DeleteValue($name,$false);$key.Dispose()}
$key=$cu.CreateSubKey($env:SALTEDFISH_RUN_KEY)
try{if($env:SALTEDFISH_RUN_LINE){$key.SetValue($name,$env:SALTEDFISH_RUN_LINE,[Microsoft.Win32.RegistryValueKind]::String)}else{$key.DeleteValue($name,$false)}}finally{$key.Dispose()}
`;
export function windowsRun(): WindowsRun {
  const keys = registryKeys();
  const run = (action: 'read' | 'write', line = '') => new Promise<string>((resolve, reject) => execFile(
    windowsSystemFile('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 20000, env: { ...process.env, SALTEDFISH_RUN_ACTION: action, SALTEDFISH_RUN_KEY: keys.run.slice(5), SALTEDFISH_RUN_APPROVED: keys.approved.slice(5), SALTEDFISH_RUN_LINE: line } },
    (error, stdout) => error ? reject(new Error('没能读写 Windows 的开机启动项。')) : resolve(stdout)));
  return {
    async read() { const value = JSON.parse(await run('read')) as { line?: string | null; disabled: boolean }; return { ...(value.line ? { line: value.line } : {}), disabled: value.disabled }; },
    async write(line) { await run('write', line); },
  };
}
const launcher = (home: string) => `"${path.join(home, 'launcher.mjs')}"`;
// conhost --headless 不弹控制台窗口；直接写 node.exe，每次登录都会闪一个黑框。
export const windowsRunLine = (home: string, node = process.execPath) => `"${windowsSystemFile('conhost.exe')}" --headless "${node}" ${launcher(home)} autostart run`;
const ownedBy = (home: string, line: string) => line.toLowerCase().includes(launcher(home).toLowerCase());
const declinedFile = (home: string) => path.join(home, 'autostart.off');

export async function windowsAutostartState(home: string, run = windowsRun()) {
  const { line, disabled } = await run.read();
  if (line === undefined) return 'off' as const;
  if (!ownedBy(home, line)) return 'other' as const;
  return disabled ? 'off' as const : 'on' as const;
}
export async function enableWindowsAutostart(home: string, run = windowsRun(), node = process.execPath) {
  const current = await run.read(), line = windowsRunLine(home, node);
  if (current.line !== undefined && !ownedBy(home, current.line)) throw new Error('开机启动项 SaltedFish 属于这台电脑上的另一个安装，未修改。');
  // Windows 不执行超过 260 个字符的 Run 项，也不报错。
  if (line.length > 260) throw new Error('安装路径太长，Windows 不会执行这个开机启动项，没有开启。');
  if (current.line !== line || current.disabled) await run.write(line);
  await rm(declinedFile(home), { force: true });
}
export async function disableWindowsAutostart(home: string, run = windowsRun()) {
  const { line } = await run.read();
  if (line !== undefined && !ownedBy(home, line)) throw new Error('开机启动项 SaltedFish 属于这台电脑上的另一个安装，未修改。');
  if (line !== undefined) await run.write();
  await writeFile(declinedFile(home), new Date().toISOString(), { mode: 0o600 });
}
/** 安装和升级时默认开启。用户用命令或任务管理器关过、属于别的安装时不动。返回之后的状态。 */
export async function defaultWindowsAutostart(home: string, run = windowsRun(), node = process.execPath) {
  const { line, disabled } = await run.read();
  if (line !== undefined && !ownedBy(home, line)) return 'other' as const;
  if (disabled || await access(declinedFile(home)).then(() => true, () => false)) return 'off' as const;
  await enableWindowsAutostart(home, run, node);
  return 'on' as const;
}
