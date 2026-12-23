import os from 'node:os';

// Chrome 把后台标签页的渲染进程放在最低优先级（Windows 上是 Idle），Agent 正在操作它时也一样。CPU 占满时它几乎分不到时间，看起来像页面卡死。
// 超时后把这段时间的占用写进报错，免得 Agent 当成页面坏了反复重试。扩展提不了这个优先级，要靠 Chrome 的启动参数（docs/npm.md）。
const STARVED = new Set(['COMMAND_TIMEOUT', 'OPERATION_HUNG', 'SCRIPT_TIMEOUT', 'NAVIGATION_TIMEOUT', 'ACTIONABILITY_TIMEOUT', 'WAIT_TIMEOUT', 'DEADLINE_EXCEEDED']);
const BUSY = 0.9, MIN_WINDOW_MS = 1000;

export interface LoadMark { at: number; busy: number; total: number }
export function loadMark(): LoadMark {
  let busy = 0, total = 0;
  for (const { times } of os.cpus()) { const sum = times.user + times.nice + times.sys + times.idle + times.irq; total += sum; busy += sum - times.idle; }
  return { at: Date.now(), busy, total };
}
// 只在浏览器和服务同机时有意义：量的是服务这台电脑。
export function starvedHint(code: string | undefined, since: LoadMark, now: LoadMark) {
  if (!code || !STARVED.has(code) || now.at - since.at < MIN_WINDOW_MS || now.total <= since.total) return '';
  const share = (now.busy - since.busy) / (now.total - since.total);
  return share < BUSY ? '' : ` 这段时间电脑的 CPU 占满了（${Math.round(share * 100)}%），Chrome 给后台标签页的优先级最低，多半是没轮到它运行，不一定是页面坏了：等负载下来再试。经常这样，请用户给 Chrome 加启动参数 --disable-renderer-backgrounding。`;
}
