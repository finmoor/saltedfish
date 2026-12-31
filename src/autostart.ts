import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureService, exists, pause, serviceStatus, stopPath } from './npm-runtime.js';
import { disableWindowsAutostart, enableWindowsAutostart, windowsAutostartState } from './windows-autostart.js';

const UNIT = 'saltedfish.service';
export interface AutostartHost { system: boolean; directory: string; userHome: string; node: string; supported(): Promise<boolean>; systemctl(...args: string[]): Promise<string>; linger(): Promise<void> }
function run(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) => execFile(command, args, { timeout: 330000 }, (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)));
}
// root 写系统服务；普通用户写用户服务，要 linger 才会在开机时启动。
export function autostartHost(): AutostartHost {
  const system = process.getuid?.() === 0, userHome = os.homedir();
  return {
    system, userHome, node: process.execPath,
    directory: system ? '/etc/systemd/system' : path.join(process.env.XDG_CONFIG_HOME || path.join(userHome, '.config'), 'systemd/user'),
    supported: async () => process.platform === 'linux' && await exists('/run/systemd/system'),
    systemctl: (...args) => run('systemctl', system ? args : ['--user', ...args]),
    linger: async () => { await run('loginctl', ['enable-linger', os.userInfo().username]); },
  };
}
const quote = (value: string) => `"${value.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
const launcher = (home: string) => path.join(home, 'launcher.mjs');
// 这个单元只在开机时拉一次服务，启停和升级还是 saltedfish 命令管。KillMode=process：停单元不带走服务。
export function autostartUnit(home: string, host: Pick<AutostartHost, 'system' | 'node' | 'userHome'>) {
  return [
    '[Unit]', 'Description=SaltedFish', ...host.system ? ['Wants=network-online.target', 'After=network-online.target'] : [], '',
    '[Service]', 'Type=oneshot', 'RemainAfterExit=yes', 'KillMode=process', 'TimeoutStartSec=300', `Environment=${quote(`HOME=${host.userHome}`)}`,
    `ExecStart=${quote(host.node)} ${quote(launcher(home))} autostart run`, '',
    '[Install]', `WantedBy=${host.system ? 'multi-user.target' : 'default.target'}`, '',
  ].join('\n');
}
const ownedBy = (home: string, unit: string) => unit.includes(quote(launcher(home)));
async function installedUnit(home: string, host: AutostartHost) {
  const file = path.join(host.directory, UNIT);
  const current = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (current !== undefined && !ownedBy(home, current)) throw new Error(`${file} 属于另一个 SaltedFish 安装，未修改。`);
  return { file, current };
}
// other：单元属于这台电脑上的另一个安装，开机起来的不是这一个，这里也改不了。
export async function autostartState(home: string, host?: AutostartHost) {
  if (!host && process.platform === 'win32') return windowsAutostartState(home);
  host ??= autostartHost();
  if (!await host.supported()) return 'unsupported' as const;
  const unit = await readFile(path.join(host.directory, UNIT), 'utf8').catch(() => undefined);
  if (unit !== undefined && !ownedBy(home, unit)) return 'other' as const;
  return await host.systemctl('is-enabled', UNIT).then(output => output.trim() === 'enabled', () => false) ? 'on' as const : 'off' as const;
}
export async function enableAutostart(home: string, host?: AutostartHost) {
  if (!host && process.platform === 'win32') return enableWindowsAutostart(home);
  host ??= autostartHost();
  if (!await host.supported()) throw new Error('这台电脑没有 systemd，要开机启动就把 saltedfish start 加到自己的启动脚本里。');
  const { file, current } = await installedUnit(home, host), unit = autostartUnit(home, host);
  if (current !== unit) {
    await mkdir(host.directory, { recursive: true }); await writeFile(file, unit, { mode: 0o644 });
    await host.systemctl('daemon-reload');
  }
  await host.systemctl('enable', '--now', UNIT);
  if (host.system) return undefined;
  return host.linger().then(() => undefined, () => `要在不登录时也启动，运行 sudo loginctl enable-linger ${os.userInfo().username}。`);
}
export async function disableAutostart(home: string, host?: AutostartHost) {
  if (!host && process.platform === 'win32') return disableWindowsAutostart(home);
  host ??= autostartHost();
  if (!await host.supported()) return;
  const { file, current } = await installedUnit(home, host);
  if (current === undefined) return;
  await host.systemctl('disable', '--now', UNIT);
  await rm(file, { force: true });
  await host.systemctl('daemon-reload');
}
// Windows 的计划任务定时跑同一条命令：Run 项被任务管理器关掉时，它也不该把服务拉起来。读不了注册表就当开着。
const stillEnabled = async (home: string) => process.platform !== 'win32' || await windowsAutostartState(home).then(state => state === 'on', () => true);
// 用户停过服务就不再自己起来。开机时网络可能还没好，监听地址不存在会启动失败，多试一会。
export async function runAutostart(home: string, { start = ensureService, enabled = () => stillEnabled(home), wait = 5000 }: { start?: typeof ensureService; enabled?: () => Promise<boolean>; wait?: number } = {}) {
  const { state, hint } = await serviceStatus(home, 'local');
  if (state === 'running' || await exists(stopPath(home, 'local')) || !await enabled()) return;
  // 进程还在、只是没响应：不强杀，重试也没用。
  if (state === 'unreachable') throw new Error(hint);
  // 启动项和计划任务都没有窗口，结果写进服务日志。
  const log = (message: string) => appendFile(path.join(home, 'logs', 'local.log'), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 }).catch(() => {});
  for (let attempt = 1; !await exists(stopPath(home, 'local')); attempt++) {
    try { await start(home, 'local', true); await log('服务没在运行，已自动启动。'); return; }
    catch (error) { if (attempt >= 12) { await log(`自动启动失败：${error instanceof Error ? error.message : error}`); throw error; } await pause(wait); }
  }
}
