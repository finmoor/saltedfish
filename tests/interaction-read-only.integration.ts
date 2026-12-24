import test from 'node:test';
import assert from 'node:assert/strict';
import {interactionHarness} from './interaction-harness.js';

// 只读执行分两步：先只执行、留下引用，再等它、按值取回（extension/executor.ts 的 evaluate）。Chrome 159 起合在一条命令里，1+1 都会被拦。
// 对着真 Chrome 核对：各种结果和不带 readOnly 时一样，真有副作用的照样拦下，跨进程 iframe 里也行。
const html=`<!doctype html><meta charset="utf-8"><title>只读</title><button id="go" data-n="3">点</button><script>
window.unhandled=0;addEventListener('unhandledrejection',()=>unhandled++);
window.loaded=Promise.resolve({a:1});window.failed=Promise.reject(new Error('坏了'));failed.catch(()=>{});window.never=new Promise(()=>{});
class Mine extends Promise{}window.mine=Mine.resolve(7);window.slow=new Promise(done=>setTimeout(()=>done('慢的'),300));
window.state=new Proxy({b:2},{get:(target,key)=>target[key]});// Chrome 按值返回代理对象就是 {}
window.nan=NaN;window.big=12n;
// 有的库到 then 里才发请求：then 调一次就是提交一次。
window.sent=0;window.lazy=()=>({then(done){sent++;setTimeout(()=>done('提交了'),2600);}});
</script>`;

test('只读执行：各种结果、真有副作用、自带 then 的对象、跨进程 iframe',{timeout:120000},async t=>{
 const h=await interactionHarness(t,html);

 await t.test('结果和不带 readOnly 时一样：普通值、对象、代理、Promise',async()=>{
  const {page,call,raw}=await h.open();
  try{
   for(const [expression,expected] of [['1+1',2],["'字'",'字'],['null',null],['undefined',null],['nan','NaN'],['big','12n'],['({a:1})',{a:1}],['[1,[2]]',[1,[2]]],['document.title','只读'],["document.querySelector('#go').dataset.n",'3'],['state',{}],['loaded',{a:1}],['slow','慢的'],['mine',7],['(async()=>document.title)()','只读'],['const n=1;n',1]] as [string,unknown][]){
    assert.deepEqual(await call('chrome_evaluate',{expression,readOnly:true}),expected,expression);
    if(!expression.startsWith('const'))assert.deepEqual(await call('chrome_evaluate',{expression}),expected,expression+'（不带 readOnly）');
   }
   assert.equal(await call('chrome_evaluate',{expression:'1+1',readOnly:true,replMode:true}),2);
   assert.equal((await raw('chrome_wait',{expression:"document.title==='只读'",readOnly:true,timeoutMs:3000})).ok,true);
   const failed=await raw('chrome_evaluate',{expression:'failed',readOnly:true});assert.equal(failed.error?.code,'JAVASCRIPT_ERROR');assert.match(failed.error!.message,/坏了/);
   assert.equal((await raw('chrome_evaluate',{expression:'never',readOnly:true,timeoutMs:300})).error?.code,'SCRIPT_TIMEOUT');
   assert.equal(await page.evaluate(()=>(window as any).unhandled),0,'页面收不到多出来的 unhandledrejection');
  }finally{await page.close();}
 });

 await t.test('真有副作用的照样拦在改动之前；普通脚本在改动前抛错是确定的失败，标签页不暂停写入',async()=>{
  const {page,call,raw}=await h.open();
  try{
   for(const expression of ["document.title='改了'",'sent++',"fetch('/')","document.querySelector('#go').click()"]){
    const blocked=await raw('chrome_evaluate',{expression,readOnly:true});assert.equal(blocked.error?.code,'SIDE_EFFECT_BLOCKED',expression);assert.equal(blocked.error?.outcome,'not_dispatched');
   }
   assert.deepEqual(await page.evaluate(()=>[document.title,(window as any).sent]),['只读',0]);
   const thrown=await raw('chrome_evaluate',{expression:"throw new Error('还没改就错了')"});assert.equal(thrown.error?.code,'JAVASCRIPT_ERROR');assert.equal(thrown.error?.outcome,'not_dispatched');
   await call('chrome_action',{action:'click',selector:'#go',observe:false});
  }finally{await page.close();}
 });

 await t.test('自带 then、又不是 Promise 的结果：只读不碰它；普通脚本照常等，then 只跑一遍',async()=>{
  const {page,call,raw}=await h.open(),sent=()=>page.evaluate(()=>(window as any).sent);
  try{
   const blocked=await raw('chrome_evaluate',{expression:'lazy()',readOnly:true});
   assert.equal(blocked.error?.code,'SIDE_EFFECT_BLOCKED');assert.match(blocked.error!.message,/自带 then 方法/);assert.equal(await sent(),0,'只读没有触发请求');
   assert.equal(await call('chrome_evaluate',{expression:'lazy()'}),'提交了');assert.equal(await sent(),1,'等得比试跑时限久，也只提交一次');
   // async 函数返回它，Chrome 会去调 then：等满原来的期限，不因为试跑到时再执行一遍。
   assert.equal(await call('chrome_evaluate',{expression:'(async()=>lazy())()'}),'提交了');assert.equal(await sent(),2);
   // 报的是 then：不怪页面换掉的 filter，也不被包大括号之前的报错盖过。
   await page.evaluate(`Array.prototype.filter=function(run){const out=[];for(let i=0;i<this.length;i++)if(run(this[i],i,this))out.push(this[i]);return out};window.builder={filter:()=>lazy()}`);
   for(const expression of ['builder.filter()','const q=lazy();q']){const blocked=await raw('chrome_evaluate',{expression,readOnly:true});assert.equal(blocked.error?.code,'SIDE_EFFECT_BLOCKED');assert.match(blocked.error!.message,/自带 then 方法/,expression);assert.doesNotMatch(blocked.error!.message,/换成了自己的 JS/);}
   assert.equal(await sent(),2);
   assert.equal(await page.evaluate(()=>(window as any).unhandled),0);
   // 原生的 Promise 直接等，不经页面改过的 then（zone.js 会改）。
   await page.evaluate(`window.thens=0;(()=>{const then=Promise.prototype.then;Promise.prototype.then=function(...args){thens++;return then.apply(this,args)}})()`);
   assert.deepEqual(await call('chrome_evaluate',{expression:'loaded',readOnly:true}),{a:1});assert.equal(await page.evaluate('thens'),0);
   // 页面换掉的 Promise（zone.js、core-js 一类）不是原生的，照样等。
   await page.evaluate(`(()=>{class PagePromise{constructor(run){this.list=[];run(v=>{this.value=v;this.done=true;this.list.forEach(f=>f(v))})}then(f){return new PagePromise(r=>{const go=v=>r(f?f(v):v);this.done?queueMicrotask(()=>go(this.value)):this.list.push(go)})}}
    window.Promise=PagePromise;window.viaPage=new PagePromise(r=>r({c:3}))})()`);
   assert.deepEqual(await call('chrome_evaluate',{expression:'viaPage',readOnly:true}),{c:3});
  }finally{await page.close();}
 });

 await t.test('跨进程 iframe 里只读读对象、等 Promise',async()=>{
  const {page,call}=await h.open();
  try{
   // 先接上调试再插 iframe：Puppeteer 和扩展同时附加一个正在创建的跨进程 iframe，它有时会一直空白（只有扩展在调试时不会）。
   await call('chrome_contexts');
   await page.evaluate(()=>{const frame=document.createElement('iframe');frame.src=`http://localhost:${location.port}/frame`;document.body.append(frame);});
   let child:any;for(let i=0;i<100&&!child;i++){child=(await call('chrome_contexts')).contexts.find((context:any)=>String(context.origin).startsWith('http://localhost:')&&context.sessionId&&context.auxData?.isDefault);if(!child)await new Promise(r=>setTimeout(r,100));}
   assert.ok(child,'iframe 在自己的进程里');const at={sessionId:child.sessionId,contextId:child.id,readOnly:true};
   await call('chrome_wait',{...at,expression:"typeof loaded==='object'",timeoutMs:10000});
   assert.deepEqual(await call('chrome_evaluate',{...at,expression:'({host:location.hostname,n:document.querySelector("#go").dataset.n})'}),{host:'localhost',n:'3'});
   assert.deepEqual(await call('chrome_evaluate',{...at,expression:'loaded'}),{a:1});
  }finally{await page.close();}
 });
});
