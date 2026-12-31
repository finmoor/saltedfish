import { execFile } from 'node:child_process';
import { access, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { windowsSystemFile } from './background-launch.js';

// Windows 登录后拉一次服务：当前用户的 Run 项。开着它，客户端才走 HTTP（client-setup.ts）；没开就用 launcher 按需拉起。
// 另有一个计划任务定时运行同一条命令，服务意外退出后靠它拉起来。开关只看 Run 项，任务建不了也不影响开机启动。
export interface WindowsRunEntry { line?: string; disabled: boolean }
export interface WindowsRun { read(): Promise<WindowsRunEntry>; write(line?: string): Promise<void> }
export interface WindowsAutostartHost { run?: WindowsRun; task?: WindowsRun; node?: string }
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
const powershell = (script: string, env: Record<string, string>, failure: string) => new Promise<string>((resolve, reject) => execFile(
  windowsSystemFile('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  { windowsHide: true, timeout: 20000, env: { ...process.env, ...env } }, (error, stdout) => error ? reject(new Error(failure)) : resolve(stdout)));
const parseEntry = (text: string): WindowsRunEntry => { const value = JSON.parse(text) as { line?: string | null; disabled: boolean }; return { ...(value.line ? { line: value.line } : {}), disabled: value.disabled }; };
export function windowsRun(): WindowsRun {
  const keys = registryKeys();
  const run = (action: 'read' | 'write', line = '') => powershell(SCRIPT, { SALTEDFISH_RUN_ACTION: action, SALTEDFISH_RUN_KEY: keys.run.slice(5), SALTEDFISH_RUN_APPROVED: keys.approved.slice(5), SALTEDFISH_RUN_LINE: line }, '没能读写 Windows 的开机启动项。');
  return { read: async () => parseEntry(await run('read')), write: async line => { await run('write', line); } };
}
const TASK_SCRIPT = String.raw`
$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$service=New-Object -ComObject Schedule.Service;$service.Connect();$folder=$service.GetFolder('\');$name=$env:SALTEDFISH_TASK_NAME
if($env:SALTEDFISH_TASK_XML){[void]$folder.RegisterTask($name,$env:SALTEDFISH_TASK_XML,6,$null,$null,3);exit}
$task=$null;foreach($item in $folder.GetTasks(1)){if($item.Name -eq $name){$task=$item}}
if($env:SALTEDFISH_TASK_ACTION -eq 'delete'){if($task){$folder.DeleteTask($name,0)};exit}
$line=$null;if($task){$line=([xml]$task.Xml).Task.Actions.Exec.Arguments}
[Console]::Write((@{line=$line;disabled=($null -ne $task -and -not $task.Enabled)}|ConvertTo-Json -Compress))
`;
const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// 不设 Duration 就一直重复；默认的“用电池不运行”和低于普通的优先级都要改掉。
const taskXml = (line: string) => `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>SaltedFish 服务意外退出后重新启动它</Description></RegistrationInfo><Triggers><TimeTrigger><Repetition><Interval>PT3M</Interval></Repetition><StartBoundary>2026-01-01T00:00:00</StartBoundary></TimeTrigger></Triggers><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT5M</ExecutionTimeLimit><Priority>5</Priority></Settings><Actions><Exec><Command>${escapeXml(windowsSystemFile('conhost.exe'))}</Command><Arguments>${escapeXml(line)}</Arguments></Exec></Actions></Task>`;
export function windowsTask(): WindowsRun {
  const root = process.env.SALTEDFISH_TEST_AUTOSTART_REGISTRY_ROOT; registryKeys(root);
  const name = root ? `SaltedFish-Test-${root.slice(-32)}` : 'SaltedFish';
  const run = (action: 'read' | 'write' | 'delete', xml = '') => powershell(TASK_SCRIPT, { SALTEDFISH_TASK_ACTION: action, SALTEDFISH_TASK_NAME: name, SALTEDFISH_TASK_XML: xml }, '没能读写 Windows 的计划任务。');
  return { read: async () => parseEntry(await run('read')), write: async line => { await (line ? run('write', taskXml(line)) : run('delete')); } };
}
const launcher = (home: string) => `"${path.join(home, 'launcher.mjs')}"`;
// conhost --headless 不弹控制台窗口；直接写 node.exe，每次登录都会闪一个黑框。
export const windowsTaskLine = (home: string, node = process.execPath) => `--headless "${node}" ${launcher(home)} autostart run`;
export const windowsRunLine = (home: string, node = process.execPath) => `"${windowsSystemFile('conhost.exe')}" ${windowsTaskLine(home, node)}`;
const ownedBy = (home: string, line: string) => line.toLowerCase().includes(launcher(home).toLowerCase());
const declinedFile = (home: string) => path.join(home, 'autostart.off');

export async function windowsAutostartState(home: string, run = windowsRun()) {
  const { line, disabled } = await run.read();
  if (line === undefined) return 'off' as const;
  if (!ownedBy(home, line)) return 'other' as const;
  return disabled ? 'off' as const : 'on' as const;
}
/** 服务意外退出后会不会自动拉起来。 */
export async function windowsRecoveryOn(home: string, task = windowsTask()) {
  const { line, disabled } = await task.read();
  return line !== undefined && ownedBy(home, line) && !disabled;
}
/** keepTask：用户在任务计划程序里禁用了任务就不动它。返回要告诉用户的话。 */
export async function enableWindowsAutostart(home: string, { run = windowsRun(), task = windowsTask(), node = process.execPath }: WindowsAutostartHost = {}, keepTask = false) {
  const current = await run.read(), line = windowsRunLine(home, node);
  if (current.line !== undefined && !ownedBy(home, current.line)) throw new Error('开机启动项 SaltedFish 属于这台电脑上的另一个安装，未修改。');
  // Windows 不执行超过 260 个字符的 Run 项，也不报错。
  if (line.length > 260) throw new Error('安装路径太长，Windows 不会执行这个开机启动项，没有开启。');
  if (current.line !== line || current.disabled) await run.write(line);
  await rm(declinedFile(home), { force: true });
  try {
    const existing = await task.read();
    if (existing.line !== undefined && !ownedBy(home, existing.line)) return '计划任务 SaltedFish 属于这台电脑上的另一个安装，服务意外退出后要运行 saltedfish start。';
    if (!(keepTask && existing.disabled)) await task.write(windowsTaskLine(home, node));
    return undefined;
  } catch { return '没能创建计划任务，服务意外退出后要运行 saltedfish start。'; }
}
export async function disableWindowsAutostart(home: string, { run = windowsRun(), task = windowsTask() }: WindowsAutostartHost = {}) {
  const { line } = await run.read();
  if (line !== undefined && !ownedBy(home, line)) throw new Error('开机启动项 SaltedFish 属于这台电脑上的另一个安装，未修改。');
  if (line !== undefined) await run.write();
  await writeFile(declinedFile(home), new Date().toISOString(), { mode: 0o600 });
  const existing = await task.read();
  if (existing.line !== undefined && ownedBy(home, existing.line)) await task.write();
}
/** 安装和升级时默认开启。用户用命令或任务管理器关过、属于别的安装时不动。返回之后的状态。 */
export async function defaultWindowsAutostart(home: string, host: WindowsAutostartHost = {}, warn: (message: string) => void = () => {}) {
  const { line, disabled } = await (host.run ?? windowsRun()).read();
  if (line !== undefined && !ownedBy(home, line)) return 'other' as const;
  if (disabled || await access(declinedFile(home)).then(() => true, () => false)) return 'off' as const;
  const warning = await enableWindowsAutostart(home, host, true);
  if (warning) warn(warning);
  return 'on' as const;
}
