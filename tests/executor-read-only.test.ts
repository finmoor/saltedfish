import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { errorInfo, type JsonObject } from '../src/shared.js';
import { loadExtension } from './extension-harness.js';

// 只读执行对着 Chrome 159 的规则跑：带 throwOnSideEffect 又带 awaitPromise 时，结果不是 Promise 就一律算有副作用，1+1 也一样。
// 这里模拟的是协议这一层，不靠装了哪版 Chrome；各版真 Chrome 的行为由 interaction-*.integration.ts 核对。
const h = await loadExtension();
const handles = new Map<string, unknown>();
let next = 0, runs = 0, sent = 0;
const sessions = new Set<string | undefined>();
// 真 Chrome 抛错时 result 也带着引用：抛出来的那个值。
function thrown(error: unknown) {
  const failed = error !== null && typeof error === 'object', value = failed ? { type: 'object', subtype: 'error', objectId: `e${++next}`, description: 'message' in error ? `${(error as Error).name}: ${(error as Error).message}` : 'Object' } : { type: typeof error, value: error };
  return { result: value, exceptionDetails: { text: 'Uncaught', exception: value } };
}
const blocked = () => thrown(new EvalError('Possible side-effect in debug-evaluate'));
const isPromise = (value: unknown) => Object.prototype.toString.call(value) === '[object Promise]';
function reply(value: unknown, byValue: boolean) {
  if (value === null || !['object', 'function'].includes(typeof value)) return { result: value === undefined ? { type: 'undefined' } : { type: typeof value, value } };
  if (byValue) return { result: { type: typeof value, value: JSON.parse(JSON.stringify(value) ?? '{}') } };
  const objectId = `h${++next}`; handles.set(objectId, value); return { result: { type: typeof value, ...(isPromise(value) ? { subtype: 'promise' } : {}), objectId } };
}
const settled = (value: unknown, byValue: boolean) => Promise.resolve(value).then(result => reply(result, byValue), thrown);
h.hooks.intercept = ({ method, params, sessionId }) => {
  if (/^Runtime\.(evaluate|callFunctionOn|awaitPromise|releaseObject)$/.test(method)) sessions.add(sessionId);
  if (method === 'Runtime.releaseObject') { handles.delete(params.objectId); return {}; }
  if (method === 'Runtime.awaitPromise') { assert.ok(isPromise(handles.get(params.promiseObjectId)), '只有 Promise 才能这样等'); return settled(handles.get(params.promiseObjectId), params.returnByValue); }
  if (method === 'Runtime.callFunctionOn') return settled(vm.runInNewContext(`(${params.functionDeclaration})`).call(handles.get(params.objectId)), params.returnByValue);
  if (method !== 'Runtime.evaluate' || params.contextId !== undefined) return undefined;
  // 顶层 const 在全局作用域建变量，算副作用；包进大括号就不算。
  if (params.throwOnSideEffect && /改动|^const /.test(params.expression)) return blocked();
  let value: unknown; runs++;
  try { value = vm.runInNewContext(params.expression, { page: { a: 1 }, never: new Promise(() => {}), later: new Promise(resolve => setTimeout(() => resolve({ b: 2 }), 20)), slow: () => new Promise(resolve => setTimeout(() => resolve('好了'), 800)), slowly: () => new Promise((_, reject) => setTimeout(() => reject(new Error('晚了')), 800)), lazy: () => ({ then(done: (value: string) => void) { sent++; setTimeout(() => done('提交了'), 60); } }) }); } catch (error) { return thrown(error); }
  if (params.throwOnSideEffect && params.awaitPromise && !params.replMode && !isPromise(value)) return blocked();
  // replMode 的结果 Chrome 总是包成 Promise，自己拆；没让它等，拿到的就是包着的。
  if (params.replMode && !params.awaitPromise) return reply(Promise.resolve({ '.repl_result': value }), params.returnByValue);
  return params.awaitPromise ? settled(value, params.returnByValue) : reply(value, params.returnByValue);
};
const evaluate = (tabId: number, expression: string, args: JsonObject = {}, ms = 2000) => h.executor.execute('page.evaluate', { tabId, expression, ...args }, h.deadline(ms));
async function failure(promise: Promise<unknown>) { try { await promise; } catch (error) { return errorInfo(error); } assert.fail('预期失败，但成功了'); }

test('只读执行：普通值、对象、Promise 都取得回来，表达式只跑一遍，引用用完就放', async () => {
  const { tabId } = h.openTab();
  for (const [expression, expected] of [['1+1', 2], ['"字"', '字'], ['null', null], ['undefined', null], ['page', { a: 1 }], ['[1,[2]]', [1, [2]]], ['later', { b: 2 }]] as [string, unknown][]) {
    runs = 0; assert.deepEqual(await evaluate(tabId, expression, { readOnly: true }), expected, expression); assert.equal(runs, 1, expression);
  }
  assert.equal(await evaluate(tabId, '1+1', { readOnly: true, replMode: true }), 2);
  assert.deepEqual(await h.executor.execute('page.wait', { tabId, expression: 'page.a===1', readOnly: true }, h.deadline()).then(result => (result as JsonObject).matched ?? true), true);
  assert.equal(handles.size, 0, '没有留下引用');
});

test('只读执行：抛错、一直不结束、真有副作用，各报各的', async () => {
  const { tabId } = h.openTab();
  assert.equal((await failure(evaluate(tabId, 'throw new Error("同步")', { readOnly: true }))).code, 'JAVASCRIPT_ERROR');
  const rejected = await failure(evaluate(tabId, 'Promise.reject(new Error("异步"))', { readOnly: true })); assert.equal(rejected.code, 'JAVASCRIPT_ERROR'); assert.match(rejected.message, /异步/);
  assert.equal((await failure(evaluate(tabId, 'never', { readOnly: true }, 100))).code, 'SCRIPT_TIMEOUT');
  const change = await failure(evaluate(tabId, '改动()', { readOnly: true })); assert.equal(change.code, 'SIDE_EFFECT_BLOCKED'); assert.equal(change.outcome, 'not_dispatched');
  assert.equal(handles.size, 0, '等不到结果也放掉引用');
});

test('自带 then、又不是 Promise 的结果：只读不碰它；普通脚本照常等，等得比试跑时限久也只跑一遍', async () => {
  const { tabId } = h.openTab(); sent = 0;
  const refused = await failure(evaluate(tabId, 'lazy()', { readOnly: true })); assert.equal(refused.code, 'SIDE_EFFECT_BLOCKED'); assert.equal(refused.outcome, 'not_dispatched'); assert.match(refused.message, /自带 then 方法/); assert.equal(sent, 0);
  // 期限 100 毫秒，试跑最多占一半：then 要等 60 毫秒，试跑里等就会超时、再跑一遍。
  assert.equal(await evaluate(tabId, 'lazy()', {}, 100), '提交了'); assert.equal(sent, 1); assert.equal(handles.size, 0);
  // 顶层 const 先被拦一次，包了大括号才碰上 then：报的是 then，不是包之前那句。
  assert.match((await failure(evaluate(tabId, 'const q=lazy();q', { readOnly: true }))).message, /自带 then 方法/); assert.equal(sent, 1);
});

test('脚本跑完、只在等它返回的 Promise：等得比试跑时限久也不跑第二遍，到期是结果不明', async () => {
  const { tabId } = h.openTab();
  // 期限 1 秒：试跑 0.5 秒加 0.2 秒宽限就到时，结果要 0.8 秒。
  runs = 0; assert.equal(await evaluate(tabId, 'slow()', {}, 1000), '好了'); assert.equal(runs, 1);
  runs = 0; const late = await failure(evaluate(tabId, 'never', {}, 200)); assert.equal(late.code, 'SCRIPT_TIMEOUT'); assert.equal(late.outcome, 'unknown'); assert.equal(runs, 1); assert.equal(handles.size, 0);
  // 时限之后才来的拒绝说不准动没动过页面；async 函数里直接抛错的照旧是确定的失败。
  runs = 0; const refused = await failure(evaluate(tabId, 'slowly()', {}, 1000)); assert.equal(refused.code, 'JAVASCRIPT_ERROR'); assert.match(refused.message, /晚了/); assert.equal(refused.outcome, undefined); assert.equal(runs, 1);
  assert.equal((await failure(evaluate(tabId, '(async()=>{throw new Error("马上")})()'))).outcome, 'not_dispatched');
});

test('跨进程 iframe：两步都发到它自己的会话', async () => {
  const { tabId } = h.openTab();
  h.fire(tabId, 'Target.attachedToTarget', { sessionId: 'S-frame', targetInfo: { targetId: 'T-f', type: 'iframe', url: 'https://frame.test/' }, waitingForDebugger: false });
  await new Promise(resolve => setTimeout(resolve, 10)); sessions.clear();
  assert.deepEqual(await evaluate(tabId, 'page', { readOnly: true, sessionId: 'S-frame' }), { a: 1 }); assert.deepEqual(await evaluate(tabId, 'later', { readOnly: true, sessionId: 'S-frame' }), { b: 2 });
  assert.deepEqual([...sessions], ['S-frame']);
});

test('不带 readOnly 的脚本照样先试跑：跑得完就不跑第二遍；改动之前抛错是确定的失败，不锁住标签页', async () => {
  const { tabId } = h.openTab();
  runs = 0; assert.deepEqual(await evaluate(tabId, 'page'), { a: 1 }); assert.equal(runs, 1);
  const info = await failure(evaluate(tabId, 'throw new Error("还没改就错了")')); assert.equal(info.code, 'JAVASCRIPT_ERROR'); assert.equal(info.outcome, 'not_dispatched');
});

test('被拦时的改写建议分 Chrome 版本：放行了的写法先不怪它，去掉以后没有可疑的才照旧列出来', async () => {
  const { tabId } = h.openTab(), own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hint = async (major: number, expression: string) => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: `Mozilla/5.0 Chrome/${major}.0.0.0 Safari/537.36` } });
    return (await failure(evaluate(tabId, expression + ';改动', { readOnly: true }))).message;
  };
  try {
    const both = 'el.closest(".a");Object.assign({},{})', call = 'el.closest(".a").frob()', stored = 'localStorage.getItem("a");Object.assign({},{})';
    assert.match(await hint(158, both), /closest 换成.*Object\.assign 换成循环/); assert.doesNotMatch(await hint(159, both), /closest/); assert.match(await hint(159, both), /Object\.assign 换成循环/);
    assert.match(await hint(159, call), /可能是这些调用：frob。/);
    assert.match(await hint(159, stored), /localStorage\['k'\]/); assert.doesNotMatch(await hint(160, stored), /localStorage/);
    assert.match(await hint(159, 'svg.getElementById("a")'), /getElementById 换成/, 'SVG 的还在拦');
    assert.match(await hint(159, 'function matches(){}'), /顶层的 var、函数声明/, '同名的函数声明不受影响');
  } finally { Object.defineProperty(globalThis, 'navigator', own!); }
});
