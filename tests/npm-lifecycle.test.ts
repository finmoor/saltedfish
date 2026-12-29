import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { access, copyFile, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as runtime from '../src/npm-runtime.js';
import { withManagementMutex } from '../src/management-lock.js';
import { projectDir } from '../src/config.js';
import { freePort, testDirectory } from './helpers.js';

const OLD = '0.2.0-beta.20', NEW = '0.2.0-beta.21';
const oldActive = { product: 'saltedfish-npm' as const, version: OLD, stateVersion: 1 };
const newActive = { product: 'saltedfish-npm' as const, version: NEW, previous: OLD, stateVersion: 2 };
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const exists = (file: string) => access(file).then(() => true, () => false);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; } };

// 假后台：只实现管理口的 /status 与 /stop，并把每次启动的版本追加到 logs/spawned-<role>.txt。
const fakeWorker = (version: string) => `const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const role=process.argv[2],home=process.argv[3],version=${JSON.stringify(version)},run=path.join(home,'run',role+'.json');
const token=crypto.randomBytes(32).toString('hex'),instanceId=crypto.randomUUID(),startedAt=new Date().toISOString();
fs.appendFileSync(path.join(home,'logs','spawned-'+role+'.txt'),version+'\\n');
const snapshot=()=>({role,home,instanceId,version,pid:process.pid,startedAt,busy:false});
const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');
 if(req.headers.authorization!=='Bearer '+token){res.writeHead(403);res.end('{}');return;}
 if(req.method==='GET'&&req.url==='/status'){res.end(JSON.stringify(snapshot()));return;}
 if(req.method==='POST'&&req.url==='/stop'){res.writeHead(202);res.end(JSON.stringify(snapshot()));setTimeout(()=>{try{fs.rmSync(run);}catch{}process.exit(0);},25);return;}
 res.writeHead(404);res.end('{}');});
server.listen(0,'127.0.0.1',()=>{fs.writeFileSync(run+'.tmp',JSON.stringify({role,home,token,instanceId,version,pid:process.pid,startedAt,port:server.address().port}));fs.renameSync(run+'.tmp',run);});
`;
async function release(home: string, version: string, stateVersion: number) {
  const directory = path.join(home, 'versions', version), files: Record<string, string> = {};
  const contents: Record<string, string> = { 'package.json': '{}', 'dist/npm-cli.js': '{}', 'dist/npm-worker.js': fakeWorker(version), 'dist/cli.js': "console.log('mcp-ok '+process.argv.slice(2).join(' '));", 'dist/gateway-cli.js': '{}', 'dist/extension/manifest.json': '{}', 'ui/index.html': '{}' };
  for (const [name, content] of Object.entries(contents)) {
    const file = path.join(directory, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content);
    files[name] = createHash('sha256').update(content).digest('hex');
  }
  await writeFile(path.join(directory, 'saltedfish-release.json'), JSON.stringify({ product: 'saltedfish-npm', version, stateVersion, files }));
}
async function lifecycleHome(options: { active?: typeof oldActive | typeof newActive; localConfig?: boolean } = {}) {
  const temp = await testDirectory(), home = await realpath(temp.directory);
  for (const folder of ['run', 'data', 'versions', 'logs', 'data/gateway', 'data/local']) await mkdir(path.join(home, folder), { recursive: true });
  await writeFile(path.join(home, 'installation.json'), JSON.stringify({ product: 'saltedfish-npm' }));
  await writeFile(path.join(home, 'data/gateway/gateway.json'), '{}');
  if (options.localConfig) await writeFile(path.join(home, 'data/local/config.json'), '{}');
  await release(home, OLD, 1); await release(home, NEW, 2);
  await runtime.saveActive(home, options.active ?? oldActive);
  return { temp, home };
}
const database = (home: string, format: number) => {
  const file = path.join(home, 'data/local/state.sqlite'), db = new DatabaseSync(file);
  db.exec(`CREATE TABLE receipts(id TEXT); INSERT INTO receipts VALUES ('keep'); PRAGMA user_version=${format}`); db.close(); return file;
};
const writeMarker = (home: string, phase: string, wasRunning: string[] = [], extra: Record<string, unknown> = {}) =>
  writeFile(path.join(home, 'maintenance'), JSON.stringify({ schemaVersion: 1, id: randomUUID(), pid: 2147483647, createdAt: new Date().toISOString(), phase, before: oldActive, after: newActive, wasRunning, ...extra }));
const spawned = async (home: string, role = 'gateway') => (await readFile(path.join(home, 'logs', `spawned-${role}.txt`), 'utf8').catch(() => '')).split('\n').filter(Boolean);
async function reapWorkers(home: string) {
  for (const role of runtime.roles) {
    const record = await runtime.runningRecord(home, role).catch(() => undefined);
    if (record && alive(record.pid)) { try { process.kill(record.pid); } catch { /* 已退出 */ } for (let i = 0; i < 50 && alive(record.pid); i++) await pause(100); }
  }
}
async function cli(args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(projectDir, 'src/npm-cli.ts'), ...args], { cwd: projectDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
  const timer = setTimeout(() => child.kill(), 90_000);
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }).finally(() => clearTimeout(timer));
  return { code, stdout, stderr };
}

test('数据格式 2 的中断升级：向前完成并在新版本上重启原运行角色，不回退任务库', async () => {
  const { temp, home } = await lifecycleHome({ active: newActive });
  try {
    const file = database(home, 2), before = await readFile(file);
    await writeMarker(home, 'starting', ['gateway']);
    const result = await runtime.recoverLock(home);
    assert.equal(result.maintenance?.state, 'completed_forward');
    assert.equal(result.maintenance?.version, NEW);
    assert.equal((await runtime.active(home)).version, NEW);
    assert.equal(await exists(path.join(home, 'maintenance')), false, '收尾后维护标记必须清除，MCP 入口恢复');
    const status = await runtime.serviceStatus(home, 'gateway');
    assert.equal(status.state, 'running');
    assert.equal(status.version, NEW);
    assert.deepEqual(await spawned(home), [NEW]);
    assert.deepEqual(await readFile(file), before, '任务数据库字节不变');
    assert.equal((await runtime.recoverLock(home)).recovered, false, '可重复执行');
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('旧版 recover-lock 失败后卡在 rolling_back 的现场（格式 2、服务已停）也能向前完成', async () => {
  const { temp, home } = await lifecycleHome({ active: newActive });
  try {
    database(home, 2);
    await writeMarker(home, 'rolling_back', ['gateway']);
    assert.equal((await runtime.recoverLock(home)).maintenance?.state, 'completed_forward');
    assert.equal((await runtime.serviceStatus(home, 'gateway')).version, NEW);
    assert.equal(await exists(path.join(home, 'maintenance')), false);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('数据格式 1 的中断升级仍回退到旧版本并在旧版本上重启（行为不变）', async () => {
  const { temp, home } = await lifecycleHome({ active: newActive });
  try {
    const file = database(home, 1), before = await readFile(file);
    await writeMarker(home, 'starting', ['gateway']);
    const result = await runtime.recoverLock(home);
    assert.equal(result.maintenance?.state, 'rolled_back');
    assert.equal((await runtime.active(home)).version, OLD);
    const status = await runtime.serviceStatus(home, 'gateway');
    assert.equal(status.state, 'running');
    assert.equal(status.version, OLD);
    assert.deepEqual(await readFile(file), before);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('数据库格式超出升级前后两个版本：停任何服务之前就拒绝，标记、阶段、服务与数据原样保留', async () => {
  const { temp, home } = await lifecycleHome({ active: newActive });
  try {
    const file = database(home, 3), before = await readFile(file);
    await runtime.startService(home, 'gateway');
    const running = await runtime.serviceStatus(home, 'gateway');
    await writeMarker(home, 'starting', ['gateway']);
    await assert.rejects(runtime.recoverLock(home), /数据库格式 3/);
    const after = await runtime.serviceStatus(home, 'gateway');
    assert.equal(after.state, 'running', '无法恢复时不能先把服务停掉');
    assert.equal(after.pid, running.pid);
    assert.equal(JSON.parse(await readFile(path.join(home, 'maintenance'), 'utf8')).phase, 'starting');
    assert.equal((await runtime.active(home)).version, NEW);
    assert.deepEqual(await readFile(file), before);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('正常升级回归：切换两个版本、重启原运行角色、标记清除', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await runtime.startService(home, 'gateway');
    const clients = await runtime.switchVersion(home, NEW);
    assert.ok(Array.isArray(clients));
    assert.equal((await runtime.active(home)).version, NEW);
    const status = await runtime.serviceStatus(home, 'gateway');
    assert.equal(status.state, 'running');
    assert.equal(status.version, NEW);
    assert.deepEqual(await spawned(home), [OLD, NEW]);
    assert.equal(await exists(path.join(home, 'maintenance')), false);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('版本已提交后清理维护标记失败：只给出告警，不触发整套停启，recover-lock 随后收尾', async () => {
  const { temp, home } = await lifecycleHome();
  const original = runtime.hooks.removeMarker;
  try {
    await runtime.startService(home, 'gateway');
    runtime.hooks.removeMarker = async () => { throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    const clients = await runtime.switchVersion(home, NEW) as Array<{ warning?: string }>;
    assert.ok(clients.some(entry => /recover-lock/.test(entry.warning ?? '')), '应有指向 recover-lock 的独立告警');
    assert.equal((await runtime.active(home)).version, NEW, '版本其实已经切换');
    assert.equal(JSON.parse(await readFile(path.join(home, 'maintenance'), 'utf8')).phase, 'committed');
    assert.deepEqual(await spawned(home), [OLD, NEW], '提交之后不能再为清理标记整套停启一次');
    runtime.hooks.removeMarker = original;
    assert.equal((await runtime.recoverLock(home)).maintenance?.state, 'completed');
    assert.equal(await exists(path.join(home, 'maintenance')), false);
  } finally { runtime.hooks.removeMarker = original; await reapWorkers(home); await temp.cleanup(); }
});

test('recover-lock --forget-run 拒绝丢弃仍在运行的服务的记录', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await runtime.startService(home, 'gateway');
    await assert.rejects(runtime.recoverLock(home, { forgetRun: 'gateway' }), /仍在运行/);
    assert.equal((await runtime.serviceStatus(home, 'gateway')).state, 'running');
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('升级中断又遇到被无关进程占用的陈旧运行记录：恢复被如实拒绝并指明出口，一条命令即可收尾', async () => {
  const { temp, home } = await lifecycleHome({ active: newActive });
  const stranger = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
  const original = runtime.hooks.inspectProcess;
  try {
    await new Promise<void>(resolve => stranger.once('spawn', () => resolve()));
    database(home, 1);
    await writeMarker(home, 'starting');
    await writeFile(path.join(home, 'run/local.json'), JSON.stringify({ role: 'local', home, token: 'a'.repeat(64), instanceId: randomUUID(), pid: stranger.pid, version: NEW, startedAt: new Date().toISOString(), port: await freePort() }));
    runtime.hooks.inspectProcess = async () => 'unknown';
    await assert.rejects(runtime.recoverLock(home), /recover-lock --forget-run local/);
    assert.equal(JSON.parse(await readFile(path.join(home, 'maintenance'), 'utf8')).phase, 'starting', '被拒绝时现场原样保留');
    const result = await runtime.recoverLock(home, { forgetRun: 'local' });
    assert.equal(result.runRecord?.role, 'local');
    assert.equal(result.maintenance?.state, 'rolled_back');
    assert.equal(await exists(path.join(home, 'maintenance')), false);
    assert.equal((await runtime.active(home)).version, OLD);
    assert.ok(alive(stranger.pid!), '全程不能结束无关进程');
  } finally {
    runtime.hooks.inspectProcess = original;
    if (stranger.exitCode === null) { stranger.kill(); await new Promise(resolve => stranger.once('close', resolve)); }
    await temp.cleanup();
  }
});

test('自动启动：后到者在有界时间内等待先到者，而不是立即失败；并发调用只启动一个后台', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    let release!: () => void;
    const holder = withManagementMutex(home, () => new Promise<void>(resolve => release = resolve));
    const begun = Date.now(), waiter = runtime.ensureService(home, 'gateway', false, 8000);
    setTimeout(() => release(), 700);
    await waiter; await holder;
    assert.ok(Date.now() - begun >= 600, '应当等到互斥释放后才启动');
    assert.equal((await runtime.serviceStatus(home, 'gateway')).state, 'running');
    assert.deepEqual(await spawned(home), [OLD]);
    await runtime.ensureService(home, 'gateway', false, 1000);
    assert.deepEqual(await spawned(home), [OLD], '已运行时是空操作');
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('自动启动：两个调用者同时到达只会启动一个后台', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await Promise.all([runtime.ensureService(home, 'gateway', false, 10_000), runtime.ensureService(home, 'gateway', false, 10_000)]);
    assert.equal((await runtime.serviceStatus(home, 'gateway')).state, 'running');
    assert.deepEqual(await spawned(home), [OLD]);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('自动启动：互斥被长时间占用时等待有上限，之后仍给出原来的占用提示', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    let release!: () => void;
    const holder = withManagementMutex(home, () => new Promise<void>(resolve => release = resolve));
    const begun = Date.now();
    await assert.rejects(runtime.ensureService(home, 'gateway', false, 400), (error: Error) => error instanceof runtime.LockBusyError && /另一个安装或恢复操作仍在进行/.test(error.message));
    const waited = Date.now() - begun;
    assert.ok(waited >= 350 && waited < 5000, `等待时长 ${waited}ms 应接近上限`);
    release(); await holder;
    assert.equal((await runtime.serviceStatus(home, 'gateway')).state, 'stopped');
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('自动启动：显式停止的服务不会被 MCP 重新拉起，也不在等待中重试', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await writeFile(runtime.stopPath(home, 'gateway'), new Date().toISOString());
    const begun = Date.now();
    await assert.rejects(runtime.ensureService(home, 'gateway', true, 5000), /显式停止/);
    assert.ok(Date.now() - begun < 3000);
    assert.deepEqual(await spawned(home), []);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('saltedfish mcp 的后到进程等待先到进程完成启动，最终正常交给 MCP 核心', async () => {
  const { temp, home } = await lifecycleHome({ localConfig: true });
  try {
    let release!: () => void;
    const holder = withManagementMutex(home, () => new Promise<void>(resolve => release = resolve));
    setTimeout(() => release(), 3500);
    const result = await cli(['mcp', '--home', home]);
    await holder;
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /mcp-ok mcp/);
    assert.deepEqual(await spawned(home, 'local'), [OLD], '只启动一个后台');
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('saltedfish mcp 碰到被杀进程留下的管理锁：接管、拉起后台并交给 MCP 核心', async () => {
  const { temp, home } = await lifecycleHome({ localConfig: true });
  try {
    await writeFile(path.join(home, 'manage.lock'), JSON.stringify({ pid: 2147483647, id: randomUUID() }));
    const result = await cli(['mcp', '--home', home]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /mcp-ok mcp/);
    assert.deepEqual(await spawned(home, 'local'), [OLD]);
    assert.equal(await exists(path.join(home, 'manage.lock')), false);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('未完成的维护事务：MCP 入口给出阶段、时间并指向 recover-lock，而不是笼统的“请稍后重连”', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await writeMarker(home, 'starting');
    const result = await cli(['mcp', '--home', home]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /recover-lock/);
    assert.match(result.stderr, /阶段 starting/);
    assert.match(result.stderr, new RegExp(`${OLD} → ${NEW}`));
    assert.match(result.stderr, /管理进程已退出/);
    assert.doesNotMatch(result.stderr, /请稍后重连。$/m);
  } finally { await temp.cleanup(); }
});

test('status/doctor 能看到未完成的维护事务和遗留锁；只有维护事务提示人处理', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await writeMarker(home, 'rolling_back', ['gateway']);
    await writeFile(path.join(home, 'manage.lock'), JSON.stringify({ pid: 2147483647, id: randomUUID() }));
    for (const command of ['status', 'doctor']) {
      const result = await cli([command, '--home', home]);
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.active.version, OLD);
      assert.equal(report.services.length, 2);
      assert.equal(report.management.maintenance.phase, 'rolling_back');
      assert.equal(report.management.maintenance.owner, 'dead');
      assert.equal(report.management.maintenance.from, OLD);
      assert.equal(report.management.maintenance.to, NEW);
      assert.deepEqual(report.management.maintenance.wasRunning, ['gateway']);
      assert.equal(report.management.manageLock.state, 'stale');
      assert.ok(report.hints.some((hint: string) => /recover-lock/.test(hint)));
      assert.ok(!report.hints.some((hint: string) => /manage\.lock/.test(hint)), '遗留锁由下一个管理操作接管，不提示');
    }
    const clean = await lifecycleHome();
    try {
      const result = await cli(['status', '--home', clean.home]);
      const report = JSON.parse(result.stdout);
      assert.equal(report.management.maintenance, null);
      assert.equal(report.management.manageLock, null);
      assert.deepEqual(report.hints, []);
    } finally { await clean.temp.cleanup(); }
  } finally { await temp.cleanup(); }
});

test('recover-lock 命令行：--forget-run 校验角色，输出里有丢弃的记录信息', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    const bad = await cli(['recover-lock', '--forget-run', 'nobody', '--home', home]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--forget-run/);
    const good = await cli(['recover-lock', '--forget-run', 'local', '--home', home]);
    assert.equal(good.code, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).recovered, false);
  } finally { await temp.cleanup(); }
});

// 历史上（beta.16–beta.21）固定 launcher 的全文，升级时只对这份已知内容做受控替换。
const LEGACY_LAUNCHER = "import{readFile,access}from'node:fs/promises';import{spawn}from'node:child_process';import path from'node:path';import{fileURLToPath}from'node:url';\nconst home=path.dirname(fileURLToPath(import.meta.url));try{try{await access(path.join(home,'maintenance'));throw new Error('SaltedFish 正在升级，请稍后重连。');}catch(e){if(e.code!=='ENOENT')throw e;}const s=JSON.parse(await readFile(path.join(home,'active.json'),'utf8'));if(s.product!=='saltedfish-npm'||!/^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$/.test(s.version))throw new Error('SaltedFish 版本标记无效');const p=spawn(process.execPath,[path.join(home,'versions',s.version,'dist/npm-cli.js'),...process.argv.slice(2),'--home',home],{stdio:'inherit',windowsHide:true});p.on('error',e=>{console.error(e.message);process.exitCode=1;});p.on('exit',(code)=>process.exit(code??1));for(const sig of['SIGTERM','SIGINT'])process.on(sig,()=>p.kill(sig));}catch(e){console.error(e.message);process.exitCode=1;}\n";
// 0.3.41 及以前发布的上一版：另起进程运行 npm-cli.js。
const SPAWNING_LAUNCHER = "import{readFile,access}from'node:fs/promises';import{spawn}from'node:child_process';import path from'node:path';import{fileURLToPath}from'node:url';\nconst home=path.dirname(fileURLToPath(import.meta.url));\nasync function notice(){let m;try{m=JSON.parse((await readFile(path.join(home,'maintenance'),'utf8')).replace(/^\\uFEFF/,''));}catch{}\nif(!m||typeof m!=='object')return'SaltedFish 有未完成的升级/维护事务。运行 saltedfish recover-lock 核查恢复后再重连 MCP；saltedfish status 可查看详情。';\nlet up=false;try{process.kill(m.pid,0);up=true;}catch(e){up=e.code==='EPERM';}\nconst detail='阶段 '+m.phase+(m.before&&m.after?'，'+m.before.version+' → '+m.after.version:'')+(m.createdAt?'，始于 '+m.createdAt:'');\nif(up&&Date.now()-Date.parse(m.createdAt)<6e5)return'SaltedFish 正在升级（'+detail+'）。请稍后重连；超过几分钟仍无变化时运行 saltedfish recover-lock 核查恢复。';\nreturn'SaltedFish 有未完成的升级/维护事务（'+detail+'），'+(up?'已长时间没有进展':'发起它的管理进程已退出')+'。运行 saltedfish recover-lock 核查恢复后再重连 MCP。';}\ntry{let pending=true;try{await access(path.join(home,'maintenance'));}catch(e){if(e.code==='ENOENT')pending=false;}if(pending)throw new Error(await notice());const s=JSON.parse(await readFile(path.join(home,'active.json'),'utf8'));if(s.product!=='saltedfish-npm'||!/^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$/.test(s.version))throw new Error('SaltedFish 版本标记无效');const p=spawn(process.execPath,[path.join(home,'versions',s.version,'dist/npm-cli.js'),...process.argv.slice(2),'--home',home],{stdio:'inherit',windowsHide:true});p.on('error',e=>{console.error(e.message);process.exitCode=1;});p.on('exit',(code)=>process.exit(code??1));for(const sig of['SIGTERM','SIGINT'])process.on(sig,()=>p.kill(sig));}catch(e){console.error(e.message);process.exitCode=1;}\n";

async function runLauncher(home: string) {
  const child = spawn(process.execPath, [path.join(home, 'launcher.mjs'), 'mcp'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => stderr += chunk);
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  return { code, stderr };
}

test('固定 launcher：维护标记存在时说明阶段，区分进行中与已中断，并指向 recover-lock', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    assert.equal(await runtime.writeLauncher(home), 'created');
    await writeMarker(home, 'starting', [], { pid: 2147483647 });
    const stale = await runLauncher(home);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /recover-lock/);
    assert.match(stale.stderr, /阶段 starting/);
    assert.match(stale.stderr, /管理进程已退出/);
    await writeMarker(home, 'starting', [], { pid: process.pid });
    const running = await runLauncher(home);
    assert.equal(running.code, 1);
    assert.match(running.stderr, /正在升级/);
    assert.match(running.stderr, /recover-lock/);
    await writeFile(path.join(home, 'maintenance'), '2026-10-01T00:00:00.000Z');
    const legacy = await runLauncher(home);
    assert.equal(legacy.code, 1);
    assert.match(legacy.stderr, /recover-lock/);
  } finally { await temp.cleanup(); }
});

test('固定 launcher：已知旧内容受控迁移为新文案，未知内容仍拒绝静默覆盖', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    assert.equal(createHash('sha256').update(LEGACY_LAUNCHER).digest('hex'), 'e0aee57ed0723b7fcd89b46b2a9bc49ca4065ec9269fa8c717615dc41e568f53', '夹具必须是真实的历史 launcher');
    const file = path.join(home, 'launcher.mjs');
    await writeFile(file, LEGACY_LAUNCHER);
    assert.equal(await runtime.writeLauncher(home), 'updated');
    const migrated = await readFile(file, 'utf8');
    assert.notEqual(migrated, LEGACY_LAUNCHER);
    assert.equal(await runtime.writeLauncher(home), 'current');
    assert.equal(await readFile(file, 'utf8'), migrated);
    assert.equal(createHash('sha256').update(SPAWNING_LAUNCHER).digest('hex'), 'd140f0563d08c46c6e3cdd291cdb64a99e95b154d43544d6bf6cfc419e896a22', '夹具必须是真实的历史 launcher');
    await writeFile(file, SPAWNING_LAUNCHER);
    assert.equal(await runtime.writeLauncher(home), 'updated');
    assert.equal(await readFile(file, 'utf8'), migrated);
    await writeFile(file, '// 用户改过\n');
    await assert.rejects(runtime.writeLauncher(home), /固定 launcher 内容不同/);
    assert.equal(await readFile(file, 'utf8'), '// 用户改过\n');
  } finally { await temp.cleanup(); }
});

test('固定 launcher 在自己的进程里运行当前版本，不另起进程，参数带上安装目录', async () => {
  const { temp, home } = await lifecycleHome();
  try {
    await runtime.writeLauncher(home);
    const { version } = await runtime.active(home), dist = path.join(home, 'versions', version, 'dist');
    await mkdir(dist, { recursive: true });
    await writeFile(path.join(dist, '../package.json'), '{"type":"module"}');
    await writeFile(path.join(dist, 'npm-cli.js'), 'console.error(JSON.stringify({ pid: process.pid, argv: process.argv.slice(1) }));process.exitCode = 3;');
    const child = spawn(process.execPath, [path.join(home, 'launcher.mjs'), 'mcp'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', chunk => stderr += chunk);
    const code = await new Promise<number | null>(resolve => child.once('close', resolve));
    assert.equal(code, 3, stderr);
    assert.deepEqual(JSON.parse(stderr), { pid: child.pid, argv: [path.join(dist, 'npm-cli.js'), 'mcp', '--home', home] });
  } finally { await temp.cleanup(); }
});

// Git Bash 的 PATH 里 whoami 是 msys 版本，不接受 Windows 参数；初始化数据目录必须固定调用系统程序。
test('Windows 初始化数据目录不受 PATH 里同名命令影响', { skip: process.platform !== 'win32' }, async t => {
  const temp = await testDirectory();
  t.after(() => temp.cleanup());
  const fake = path.join(temp.directory, 'fake'), system = path.join(process.env.SystemRoot!, 'System32');
  await mkdir(fake);
  // hostname.exe 不输出用户 SID，也不接受这些参数：命中它就和 Git Bash 下一样初始化失败。
  for (const name of ['whoami.exe', 'icacls.exe']) await copyFile(path.join(system, 'hostname.exe'), path.join(fake, name));
  const original = process.env.PATH;
  process.env.PATH = fake + path.delimiter + original;
  t.after(() => { process.env.PATH = original; });
  const home = await runtime.ensureHome(path.join(temp.directory, 'home'));
  assert.equal(await exists(path.join(home, 'installation.json')), true);
});

// 客户端结束会话：按父子关系杀整棵树（taskkill /T）；job 时调用方还在一个“关闭即结束、不许脱离”的 Job 里，包装进程一退出 Job 就关闭。
const ENTER_JOB = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Job {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, int length);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter() {
    var limits = new byte[144]; limits[17] = 0x20; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    var job = CreateJobObject(IntPtr.Zero, null);
    if (!SetInformationJobObject(job, 9, limits, limits.Length) || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new InvalidOperationException();
  }
}
'@
[Job]::Enter(); & $env:SALTEDFISH_TEST_NODE --import tsx $env:SALTEDFISH_TEST_CALLER`;
async function startThenEndSession(home: string, options: { job: boolean; before?: string; start?: string }) {
  const caller = path.join(home, 'caller.mts'), url = (file: string) => JSON.stringify(pathToFileURL(path.join(projectDir, 'src', file)).href);
  // plain 是对照：只靠 detached 的进程必须被带走，否则这个场景什么也没证明。
  await writeFile(caller, `import { spawn } from 'node:child_process'; import { startService } from ${url('npm-runtime.ts')}; ${options.before?.replace('BACKGROUND', url('background-launch.ts')) ?? ''}
    const plain = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
    const service = ${options.start ?? `await startService(${JSON.stringify(home)}, 'gateway')`};
    console.log(JSON.stringify({ plain: plain.pid, service: service.pid })); setInterval(() => {}, 1000);`);
  const system = (...parts: string[]) => path.join(process.env.SystemRoot || 'C:/Windows', 'System32', ...parts), env = { ...process.env, SALTEDFISH_TEST_NODE: process.execPath, SALTEDFISH_TEST_CALLER: caller };
  const session = options.job ? spawn(system('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', ENTER_JOB], { cwd: projectDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, ['--import', 'tsx', caller], { cwd: projectDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; session.stderr.on('data', chunk => stderr += chunk);
  const closed = new Promise(resolve => session.once('close', resolve));
  const pids = await new Promise<{ plain: number; service: number }>((resolve, reject) => {
    let stdout = ''; session.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('}')) resolve(JSON.parse(stdout)); });
    session.once('error', reject); void closed.then(() => reject(new Error(`调用方提前退出：${stderr}`)));
  });
  await new Promise(resolve => spawn(system('taskkill.exe'), ['/PID', String(session.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).once('close', resolve));
  await closed;
  for (let i = 0; i < 50 && alive(pids.plain); i++) await pause(100);
  assert.equal(alive(pids.plain), false, '对照进程没被带走，场景没有搭成');
  return pids.service;
}

test('Windows：启动服务的会话被按进程树和 Job 结束后，服务照常运行', { skip: process.platform !== 'win32' }, async () => {
  const { temp, home } = await lifecycleHome();
  try {
    const service = await startThenEndSession(home, { job: true });
    await pause(500);
    const status = await runtime.serviceStatus(home, 'gateway');
    assert.equal(status.state, 'running'); assert.equal(status.pid, service);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('Windows：原生包和开发版的 mcp 拉起的服务，同样不随会话结束', { skip: process.platform !== 'win32' }, async () => {
  const temp = await testDirectory(), port = await freePort(), entry = path.join(projectDir, 'dist/cli.js');
  const env = { CHROME_MCP_DATA_DIR: temp.directory, CHROME_MCP_PORT: String(port) }, health = `http://127.0.0.1:${port}/health`;
  let service = 0;
  try {
    // 和客户端一样把 mcp 当子进程起；服务是它再拉起来的。
    service = await startThenEndSession(temp.directory, { job: true, start: `await (async () => {
      const { readFile } = await import('node:fs/promises');
      spawn(process.execPath, [${JSON.stringify(entry)}, 'mcp'], { env: { ...process.env, ...${JSON.stringify(env)} }, windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] });
      for (let i = 0; i < 300; i++) {
        const pid = await fetch(${JSON.stringify(health)}).then(() => readFile(${JSON.stringify(path.join(temp.directory, 'service.pid'))}, 'utf8')).then(Number, () => 0);
        if (pid) return { pid };
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('服务没有起来');
    })()` });
    await pause(500);
    assert.equal(alive(service), true); assert.equal((await fetch(health)).status, 200);
    assert.doesNotMatch(await readFile(path.join(temp.directory, 'service.log'), 'utf8'), /改为直接启动/);
  } finally {
    const stop = spawn(process.execPath, [entry, 'stop'], { env: { ...process.env, ...env }, windowsHide: true, stdio: 'ignore' });
    await new Promise(resolve => stop.once('close', resolve));
    for (let i = 0; i < 100 && service && alive(service); i++) await pause(100);
    await temp.cleanup();
  }
});

test('Windows：WMI 用不了时服务照样启动，会话按进程树结束带不走它', { skip: process.platform !== 'win32' }, async () => {
  const { temp, home } = await lifecycleHome();
  try {
    const service = await startThenEndSession(home, { job: false, before: "import { hooks } from BACKGROUND; hooks.spawnByWmi = async () => { throw new Error('blocked'); };" });
    await pause(500);
    const status = await runtime.serviceStatus(home, 'gateway');
    assert.equal(status.state, 'running'); assert.equal(status.pid, service);
    assert.match(await readFile(path.join(home, 'logs/gateway.log'), 'utf8'), /blocked。改为直接启动/);
  } finally { await reapWorkers(home); await temp.cleanup(); }
});

test('服务一启动就退出：不等满时限就报错，进程自己的报错进日志；环境变量和中文路径原样传到', async () => {
  const { temp, home } = await lifecycleHome();
  const name = 'SALTEDFISH_TEST_ENV', value = '中文 "引号" %PATH% 🐟\\', moved = path.join(home, '中文 目录');
  try {
    process.env[name] = value;
    for (const entry of ['active.json', 'data', 'versions', 'run', 'logs']) await cp(path.join(home, entry), path.join(moved, entry), { recursive: true });
    const worker = path.join(moved, 'versions', OLD, 'dist/npm-worker.js');
    await writeFile(worker, `console.error(JSON.stringify([process.env.${name}, process.cwd(), process.argv.slice(2)])); throw new Error('worker-broken');`);
    const begun = Date.now();
    await assert.rejects(runtime.startService(moved, 'gateway'), /服务未就绪/);
    assert.ok(Date.now() - begun < 9000, '服务已经退出，不该等满时限');
    const log = await readFile(path.join(moved, 'logs/gateway.log'), 'utf8');
    assert.deepEqual(JSON.parse(log.split('\n')[0]!), [value, moved, ['gateway', moved]]);
    assert.match(log, /worker-broken/);
  } finally { delete process.env[name]; await temp.cleanup(); }
});
