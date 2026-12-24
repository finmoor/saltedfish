import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Browser} from 'puppeteer-core';
import {launchTestChrome} from './chrome-launch.js';
import {fixture,testDirectory} from './helpers.js';
import {bridgeToken} from '../src/auth.js';
import {projectDir} from '../src/config.js';

// 设置页里点“重新加载”。Chrome 在原来的扩展进程里起新后台，设置页的主线程正忙时，进程还没换上新清单新后台就起来了，Chrome 不认它：
// 扩展从此没有后台、一直离线。所以先等页面开稳再重载；真丢了后台，设置页要说得出来、救得回来。
const built=path.join(projectDir,'dist/extension'),sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until<T>(read:()=>T|undefined|false|Promise<T|undefined|false>,what:string,ms=20000):Promise<T>{for(const end=Date.now()+ms;Date.now()<end;await sleep(20)){const value=await read();if(value)return value;}throw new Error('等待超时：'+what);}

// 旧版扩展连上服务以后，文件夹里换成服务带的新版：这时设置页的按钮是“重新加载”。
async function outdated(t:test.TestContext){
 const f=await fixture(),work=await testDirectory(),folder=path.join(work.directory,'extension'),user=path.join(work.directory,'chrome');let browser:Browser|undefined;
 t.after(async()=>{try{await browser?.close();}finally{await f.cleanup();await work.cleanup();}});
 await cp(built,folder,{recursive:true});await mkdir(user);const file=path.join(folder,'manifest.json'),release=await readFile(file,'utf8'),version=JSON.parse(release).version as string;
 await writeFile(path.join(folder,'pairing.json'),JSON.stringify({port:f.config.port,token:bridgeToken(f.config)}));await writeFile(file,JSON.stringify({...JSON.parse(release),version:'0.0.1',version_name:'旧版'}));
 browser=await launchTestChrome({headless:true,pipe:true,enableExtensions:[folder],userDataDir:user,args:['--no-first-run','--no-default-browser-check']});
 const profileId=(await until(()=>f.service.broker.listProfiles().find(item=>item.online),'扩展连上服务')).id,running=()=>f.service.broker.profiles.get(profileId)?.info.version;
 // 手动加载的扩展，开发者模式关着时重载会被停用。
 const manager=await browser.newPage();await manager.goto('chrome://extensions');
 const id=await manager.evaluate(async()=>{const api=(globalThis as any).chrome.developerPrivate;await api.updateProfileConfiguration({inDeveloperMode:true});return (await api.getExtensionsInfo({})).find((item:{name:string})=>item.name==='SaltedFish').id as string;});await manager.close();
 assert.equal(running(),'0.0.1');await writeFile(file,release);
 const open=async()=>{const page=await browser!.newPage();await page.goto(`chrome-extension://${id}/options.html`);return page;};
 return {version,running,open,browser};
}

test('一打开设置页就点重新加载：等页面开稳了才重载，后台自己连回来',{timeout:120000},async t=>{
 const {version,running,open}=await outdated(t),page=await open();
 await page.waitForFunction(()=>document.querySelector('#update-button')!.textContent==='重新加载'&&!document.querySelector<HTMLElement>('#update-strip')!.hidden);
 const opened=await page.evaluate(()=>performance.timeOrigin);await page.click('#update-button');
 await until(()=>!running(),'重载时断开');const age=Date.now()-opened;assert.ok(age>=1500,`页面才开了 ${Math.round(age)} 毫秒就重载`);
 await until(()=>running()===version,'重载后连回来');
});

test('重载把后台弄丢了：设置页写明没有启动，点重新加载就恢复',{timeout:120000},async t=>{
 const {version,running,open}=await outdated(t),page=await open();await sleep(1500);
 await page.evaluate(()=>{void (globalThis as any).chrome.runtime.sendMessage({type:'extension.update.restart'});setTimeout(()=>{for(const end=performance.now()+1500;performance.now()<end;);},60);});
 await until(()=>!running(),'重载时断开');
 const skip=()=>t.diagnostic('这次 Chrome 没有丢下新后台，后面没测到');if(await until(()=>running()===version,'',4000).catch(()=>false))return skip();
 // 慢机器上新后台可能只是连得慢：等提示的同时看它回来没有。
 const again=await open(),seen=await until(async()=>running()===version?'连回来了':await again.evaluate(()=>document.querySelector('#update-title')!.textContent==='扩展的后台没有启动'&&!document.querySelector<HTMLElement>('#update-strip')!.hidden)&&'提示','设置页写明后台没有启动',30000);
 if(seen!=='提示')return skip();
 await again.click('#update-button');await until(()=>running()===version,'点重新加载后连回来');
});
