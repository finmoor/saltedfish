import { connect } from 'node:net';
import { spawnDetached } from './background-launch.js';

// Windows 的中转进程，见 background-launch.ts。参数：交回 PID 的管道、日志、服务的入口和参数。
const [pipe, log, ...args] = process.argv.slice(2);
const reply = await spawnDetached(args, { cwd: process.cwd(), env: process.env, log: log! }).then(pid => ({ pid }), (error: Error) => ({ error: error.message }));
// 调用方可能已经被结束，交不回去也不影响服务。
connect(pipe!).on('error', () => {}).write(`${JSON.stringify(reply)}\n`);
