import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, open } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export interface BackgroundOptions { cwd: string; env: NodeJS.ProcessEnv; log: string }
// 按裸名查找会命中 PATH 或当前目录里的同名程序，例如 Git Bash 的 whoami 不接受 Windows 参数。
export const windowsSystemFile = (...segments: string[]) => path.join(process.env.SystemRoot || process.env.windir || 'C:/Windows', 'System32', ...segments);

export async function spawnDetached(args: string[], options: BackgroundOptions) {
  const output = await open(options.log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, detached: true, windowsHide: true, stdio: ['ignore', output.fd, output.fd] });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return child.pid!;
  } finally { await output.close(); }
}

// WMI 起的进程由系统的 WMI 宿主创建，不在调用方的进程树和 Job 里。
// CreateFlags：脱离 Job（不带就受 WMI 宿主自己的内存配额限制）、Unicode 环境块、新进程组、不带控制台。
const WMI_CREATE = [
  "$ErrorActionPreference='Stop'", '$i=[Console]::In.ReadToEnd()|ConvertFrom-Json',
  '$s=New-CimInstance -ClassName Win32_ProcessStartup -Namespace root/cimv2 -ClientOnly -Property @{ShowWindow=[uint16]0;CreateFlags=[uint32]0x1000608;EnvironmentVariables=[string[]]$i.env}',
  'exit (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$i.line;CurrentDirectory=$i.cwd;ProcessStartupInformation=$s}).ReturnValue',
].join(';');
const quote = (value: string) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
async function spawnByWmi(args: string[], { cwd, env }: BackgroundOptions) {
  const variables = Object.entries(env).filter(([, value]) => value !== undefined);
  // 转成纯 ASCII，不受控制台代码页影响。
  const input = JSON.stringify({ line: [process.execPath, ...args].map(quote).join(' '), cwd, env: variables.map(([name, value]) => `${name}=${value}`) })
    .replace(/[^\0-\x7f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(windowsSystemFile('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', WMI_CREATE], {
      windowsHide: true, timeout: 10_000,
      // 从 PowerShell 7 继承来的模块路径会让 5.1 加载错模块。
      env: Object.fromEntries(variables.filter(([name]) => name.toLowerCase() !== 'psmodulepath')),
    }, error => error ? reject(new Error(`WMI 启动失败：${error.code ?? '超时'}`)) : resolve());
    child.stdin?.on('error', () => { /* 没起来时由上面的回调报告 */ }).end(input);
  });
}
// 测试替身入口。
export const hooks = { spawnByWmi };

/**
 * 启动后台服务，返回它的 PID。
 * Windows 上客户端结束会话时，会按父子关系（taskkill /T）或 Job 结束整棵进程树，detached 两样都躲不开。
 * 所以由 WMI 起一个中转进程（background-relay.ts），它起服务、交回 PID 就退出。WMI 用不了时直接起中转进程，至少脱离父子关系。
 */
export async function launchBackground(args: string[], options: BackgroundOptions) {
  if (process.platform !== 'win32') return spawnDetached(args, options);
  const pipe = `\\\\.\\pipe\\saltedfish-${randomUUID()}`, server = createServer();
  const relay = [fileURLToPath(new URL('../dist/background-relay.js', import.meta.url)), pipe, options.log, ...args];
  const reported = new Promise<{ pid?: number; error?: string }>(resolve => server.on('connection', socket => {
    let text = '';
    socket.setEncoding('utf8').on('error', () => {}).on('data', chunk => {
      text += chunk; if (!text.endsWith('\n')) return;
      socket.destroy(); resolve(JSON.parse(text));
    });
  }));
  const report = () => Promise.race([reported, delay(5000, undefined, { ref: false }).then(() => { throw new Error('后台进程没有启动起来'); })]);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve); });
  try {
    await hooks.spawnByWmi(relay, options).then(report).catch(async (error: Error) => {
      await appendFile(options.log, `${new Date().toISOString()} ${error.message}。改为直接启动，结束当前会话可能带走服务。\n`, { mode: 0o600 });
      await spawnDetached(relay, options);
    });
    const { pid, error } = await report();
    if (!pid) throw new Error(error);
    return pid;
  } finally { server.close(); }
}
