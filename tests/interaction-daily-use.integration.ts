import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { interactionHarness } from './interaction-harness.js';

// 日常操作记录里反复出现的几个问题，用真 Chrome 复现：
// 上传组件收下文件当场清空文件框，读回是空的，被当成没设上；富文本编辑器每行末尾自己放一个零宽字符，填对了也报对不上；
// 页面没反应时关标签页一直等调试连上，卡满 30 秒还关不掉；动作还没发出去就到期，也被当成结果不明、暂停写入。
const html = `<!doctype html><meta charset="utf-8"><title>日常</title>
<input type="file" id="kept"><input type="file" id="cleared"><div id="host"></div>
<button id="stall-move">移上来就卡</button><button id="stall-press">按下就卡</button>
<div id="editor" contenteditable style="width:300px;min-height:40px"><div class="line">\u200b</div></div><div id="strict" contenteditable style="width:300px;min-height:40px"></div>
<script>
window.log=[];
const watch=(input,clear)=>{for(const type of ['input','change'])input.addEventListener(type,()=>{window.log.push(type+':'+[...input.files].map(f=>f.name).join());if(type==='change'&&clear)input.value='';});};
const inner=document.createElement('input');inner.type='file';inner.id='inside';
document.querySelector('#host').attachShadow({mode:'open'}).append(inner);
// 仿一类编辑器：每行末尾留一个零宽空格放光标。
document.querySelector('#editor').addEventListener('input',event=>{for(const line of event.currentTarget.childNodes){const text=line.textContent.replace(/\\u200b/g,'')+'\\u200b';if(line.textContent!==text)line.textContent=text;}});
// 真会改写内容的编辑器：数字都丢掉。
document.querySelector('#strict').addEventListener('input',event=>{const node=event.currentTarget;const text=node.textContent.replace(/\\d/g,'');if(node.textContent!==text)node.textContent=text;});
// 主线程卡住几秒：鼠标移上去就卡的只卡一次，按下就卡的每次都卡。
window.stall=ms=>{const end=performance.now()+ms;while(performance.now()<end);};window.hits={move:0,press:0};
const [onMove,onPress]=['#stall-move','#stall-press'].map(selector=>document.querySelector(selector));
window.armMove=()=>onMove.addEventListener('mousemove',()=>window.stall(3500),{once:true});
onMove.addEventListener('mousedown',()=>window.hits.move++);onPress.addEventListener('mousedown',()=>{window.hits.press++;window.stall(3500);});
watch(document.querySelector('#kept'),false);watch(document.querySelector('#cleared'),true);watch(inner,true);
</script>`;

test('日常使用里的误报和卡死', async t => {
  const h = await interactionHarness(t, html);
  const file = path.join(h.config.dataDir, '..', `${path.basename(h.config.dataDir)}-封面.png`), size = 1234, name = path.basename(file);
  await writeFile(file, Buffer.alloc(size, 1)); t.after(() => rm(file, { force: true }));
  // 和服务同机上传时发给扩展的命令一样：带上服务核对过的名字和大小。
  const upload = (tabId: number, target: object, expected = size) => h.service.broker.command(h.profile.id, 'page.upload', { tabId, ...target, paths: [file], expectedFiles: [{ name, size: expected }] }, 20000) as Promise<{ files: { name: string; size: number }[]; cleared?: boolean }>;

  await t.test('页面收下文件就清空文件框：读得回它收下的文件，不报对不上；页面收到的事件不变', async () => {
    const { page, target, call } = await h.open();
    const found = await call('chrome_inspect', { limit: 50 }), inside = found.elements.filter((item: { fileCount?: number }) => item.fileCount !== undefined)[2].ref;
    for (const [where, cleared] of [[{ selector: '#kept' }, undefined], [{ selector: '#cleared' }, true], [{ ref: inside }, true]] as const) {
      await page.evaluate(() => { (window as any).log = []; });
      // 连传两次：第二次读到的是第二次的，不是上次留下的。
      for (let round = 0; round < 2; round++) {
        const result = await upload(target.tabId, where);
        assert.deepEqual(result.files, [{ name, size }], JSON.stringify(where)); assert.equal(result.cleared, cleared, JSON.stringify(where));
      }
      // 没清空过的那个，第二次内容没变，Chrome 不再派发事件。
      assert.deepEqual(await page.evaluate(() => (window as any).log), Array(cleared ? 2 : 1).fill([`input:${name}`, `change:${name}`]).flat(), JSON.stringify(where));
    }
    await page.close();
  });

  await t.test('真对不上的照样报结果不明，清空过的也认得出', async () => {
    const { page, target } = await h.open();
    for (const selector of ['#kept', '#cleared']) await assert.rejects(upload(target.tabId, { selector }, size + 1), (error: any) => error.code === 'UPLOAD_FILE_MISMATCH' && error.details?.outcome === 'unknown', selector);
    await page.close();
  });

  await t.test('编辑器自己放的零宽字符不算内容：填写、等待、读回都按看得见的文字；真改了内容的照样报', async () => {
    const { page, call, raw } = await h.open();
    for (const text of ['今天天气很好，适合出门走走', '第一行\n第二行 👨‍👩‍👧']) {
      const filled = await call('chrome_action', { action: 'fill', selector: '#editor', text });
      assert.equal(filled.verified, true, text); assert.match(await page.$eval('#editor', element => element.textContent!), /\u200b/, '零宽字符确实在');
      assert.equal((await call('chrome_wait', { selector: '#editor', valueEquals: text, timeoutMs: 15000 })).matched, true);
    }
    const typed = await call('chrome_action', { action: 'type', selector: '#editor', text: '！' }); assert.match(typed.value, /！/); assert.doesNotMatch(typed.value, /\u200b/, '读回的内容里没有零宽字符');
    const changed = await raw('chrome_action', { action: 'fill', selector: '#strict', text: '一共12个苹果' });
    assert.equal(changed.error?.code, 'EDIT_NOT_APPLIED', JSON.stringify(changed)); assert.equal(await page.$eval('#strict', element => element.textContent), '一共个苹果');
    await call('chrome_recover_tab'); await page.close();
  });

  await t.test('页面卡住到期：输入、脚本还没发出的算未派发，直接再试；已经按下的才算不明；批量交回做完的步骤', async () => {
    const { page, call, raw } = await h.open(), sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const hits = () => page.evaluate(() => (window as any).hits as { move: number; press: number }), arm = () => page.evaluate(() => (window as any).armMove());
    // 鼠标移上去页面就卡住，还没按下。
    await arm(); const moved = await raw('chrome_action', { action: 'click', selector: '#stall-move', timeoutMs: 2500 });
    assert.deepEqual([moved.error?.code, moved.error?.outcome], ['OPERATION_HUNG', 'not_dispatched'], JSON.stringify(moved)); assert.equal((await hits()).move, 0, '真的没按下');
    await call('chrome_action', { action: 'click', selector: '#stall-move', timeoutMs: 15000 }); assert.equal((await hits()).move, 1, '不用恢复，直接再试');
    // 动作还没到扩展：准备那一步就卡住。
    await call('chrome_evaluate', { expression: 'setTimeout(()=>stall(4000),200);1' }); await sleep(400);
    const early = await raw('chrome_action', { action: 'click', selector: '#stall-move', timeoutMs: 1500 });
    assert.equal(early.error?.outcome, 'not_dispatched', JSON.stringify(early)); assert.equal((await hits()).move, 1);
    // 调试没连上时卡住：脚本没跑。
    await call('chrome_evaluate', { expression: 'setTimeout(()=>stall(4000),600);1' }); await call('chrome_detach_tab'); await sleep(900);
    const never = await raw('chrome_evaluate', { expression: 'window.ran=(window.ran||0)+1', timeoutMs: 1500 });
    assert.deepEqual([never.error?.code, never.error?.outcome], ['OPERATION_HUNG', 'not_dispatched'], JSON.stringify(never)); assert.equal(await page.evaluate(() => (window as any).ran), undefined);
    // 批量第二步卡住：第一步的结果交回来，说清停在哪一步。
    await arm(); const batch = await raw('chrome_batch', { timeoutMs: 3000, steps: [{ operation: 'page.evaluate', args: { expression: 'window.first=(window.first||0)+1' } }, { operation: 'page.action', args: { action: 'click', selector: '#stall-move' } }, { operation: 'page.evaluate', args: { expression: 'window.third=1' } }] });
    const data = batch.data as { failedIndex: number; results: { result: unknown }[]; note: string };
    assert.deepEqual([batch.error?.outcome, data.failedIndex, data.results.map(item => item.result)], ['not_dispatched', 1, [1]], JSON.stringify(batch)); assert.match(data.note, /第 2 步还没有发出/);
    assert.deepEqual(await page.evaluate(() => [(window as any).first, typeof (window as any).third, (window as any).hits.move]), [1, 'undefined', 1]);
    assert.equal(h.service.state.protection().unknown, 0, '到这里没有待核查记录');
    // 按下去以后才卡住：可能已经生效，照旧算不明。
    const pressed = await raw('chrome_action', { action: 'click', selector: '#stall-press', timeoutMs: 2500 });
    assert.equal(pressed.error?.outcome, 'unknown', JSON.stringify(pressed)); assert.equal((await hits()).press, 1);
    await call('chrome_recover_tab'); await page.close();
  });

  for (const args of [{}, { beforeUnload: 'accept' }]) await t.test(`页面死循环、调试也断开了：照样关得掉 ${JSON.stringify(args)}`, async () => {
    // 换一个域名：同一网站的标签页可能共用渲染进程，别的用例会跟着卡住。
    const opened = await h.service.invoke('chrome_new_tab', { profileId: h.profile.id, url: `http://hang${Object.keys(args).length}.localhost:${h.port}/` }, 'interaction-test');
    assert.ok(opened.ok, JSON.stringify(opened.error));
    const target = { profileId: h.profile.id, tabId: (opened.data as { tabId: number }).tabId }, run = (name: string, extra: object = {}) => h.service.invoke(name, { ...target, ...extra }, 'interaction-test');
    const armed = await run('chrome_evaluate', { expression: "addEventListener('beforeunload',()=>{});setTimeout(()=>{for(;;);},300);1" });
    assert.ok(armed.ok, JSON.stringify(armed.error)); assert.ok((await run('chrome_detach_tab')).ok);
    await new Promise(resolve => setTimeout(resolve, 600));
    const started = Date.now(), closed = await run('chrome_close_tab', args);
    assert.ok(closed.ok, JSON.stringify(closed.error)); assert.deepEqual(closed.data, { closed: true, unresponsive: true });
    assert.ok(Date.now() - started < 20000, `没有等到 30 秒的期限：${Date.now() - started}ms`);
    const tabs = await h.service.invoke('chrome_tabs', { profileId: h.profile.id }, 'interaction-test');
    assert.equal((tabs.data as { items: { tabId: number }[] }).items.some(item => item.tabId === target.tabId), false, '标签页真的没了');
  });
});
