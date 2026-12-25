import {copyText} from './workspace.js';
import {serviceTransportLabel,loopbackAddress} from './service-address.js';
const $=selector=>document.querySelector(selector);
export function initializeConnections({request,el,button,run,status,getProfiles}){
  let generation=0,code='',listKey='',pending,created;
  // 刚生成的配对码被扩展用掉（配对记录绑上了浏览器）就收尾：清掉用过的码、收起“连接另一个 Chrome”。
  // 用户已经在填下一个名称时不动名称框。
  function finishCreated(pairings){
    if(!created)return;const record=pairings.find(p=>p.id===created.id);
    if(!record||record.revoked){created=undefined;return;}if(!record.profileId)return;
    code='';$('#browser-connection-code').value='';$('#browser-pairing-created').hidden=true;$('#copy-browser-pairing').disabled=true;$('#pairing-feedback').textContent='';
    if($('#pair-browser-label').value.trim()===created.label){$('#pair-browser-label').value='';$('#pair-browser-manage').checked=false;$('#add-browser').open=false;}
    created=undefined;
  }
  async function refresh(){const revision=++generation;const data=await request('/browser-pairings');if(revision!==generation)return;finishCreated(data.pairings);const names=new Map(getProfiles().map(p=>[p.id,p.label])),active=data.pairings.filter(p=>!p.revoked),key=JSON.stringify(active.map(p=>[p,names.get(p.profileId)]));if(key===listKey)return;listKey=key;const list=$('#browser-pairings');list.replaceChildren();for(const p of active){const name=names.get(p.profileId)||p.label,row=el('div',undefined,'pairing-row'),info=el('div');info.append(el('strong',name),el('p',p.profileId?'已配对 · '+p.profileId.slice(0,8):'等待连接','muted'));if(p.canManage)info.append(el('small','可打开管理页'));row.append(info);if(p.canManage)row.append(button('撤销管理权限',async()=>{await request('/browser-pairings/'+p.id+'/management','DELETE');await refresh();}));row.append(button('撤销配对',async()=>{if(!confirm('撤销“'+name+'”的配对？浏览器会断开，网站登录不变。'))return;await request('/browser-pairings/'+p.id,'DELETE');await refresh();},'danger'));list.append(row);}}
  // 扩展重装后原配对的令牌找不回来了：换发一个带原身份的配对码，名称、授权和记录都接得上。
  async function reconnect(profile){const data=await request('/browser-pairings','POST',{label:profile.label,profileId:profile.id,replace:true});pending={profileId:profile.id,code:data.connectionCode};await refresh();}
  function reconnectPanel(profile){if(pending?.profileId!==profile.id)return;if(profile.online){pending=undefined;return;}const panel=el('div',undefined,'reconnect-panel'),field=el('textarea');field.readOnly=true;field.rows=3;field.value=pending.code;field.setAttribute('aria-label','配对码');panel.append(el('p','粘贴到这个 Chrome 的扩展，点“连接”。原来的配对已作废。'),field,button('复制配对码',node=>copyText(field.value,node)));return panel;}
  $('#create-browser-pairing').onclick=event=>void run(event.currentTarget,async()=>{const label=$('#pair-browser-label').value.trim();if(!label||label.length>100)throw new Error('名称要 1–100 个字符。');const data=await request('/browser-pairings','POST',{label,canManage:$('#pair-browser-manage').checked});code=data.connectionCode;created={id:data.pairingId,label};$('#browser-connection-code').value=code;$('#browser-pairing-created').hidden=false;$('#copy-browser-pairing').disabled=false;$('#pairing-feedback').textContent='已生成，复制后粘贴到扩展。';await refresh();});
  $('#copy-browser-pairing').onclick=event=>void run(event.currentTarget,()=>copyText(code,event.currentTarget),()=>!!code);
  $('#copy-lan-command').onclick=event=>void run(event.currentTarget,()=>copyText($('#lan-command').textContent,event.currentTarget));
  // 别的电脑上的 Chrome 连不上时，写明原因和改监听的命令；只监听本机的，配对码也只有本机能用。
  function showReach(data){
    const local=loopbackAddress(new URL(data.serviceUrl||location.origin).hostname);
    $('#lan-setup').hidden=!local&&!data.lanDown;$('#pairing-local-only').hidden=!local;
    $('#lan-reason').textContent=(local?'服务只监听本机':'服务监听的内网 IP 不在了')+'，先在服务这台电脑运行：';
    $('#lan-command').textContent=`saltedfish install --host ${data.lanAddress||'<内网 IP>'} --no-connect`;
  }
  return{refresh,reconnect,reconnectPanel,update(data){showReach(data);$('#connected-service-url').textContent=data.serviceUrl||location.origin;$('#connected-service-machine').textContent=data.serviceMachine||'未提供';$('#connected-service-version').textContent=data.version;$('#connected-service-transport').textContent=serviceTransportLabel(data.serviceUrl||location.origin);$('#helper-host-note').textContent='只改 '+(data.serviceMachine||'服务这台电脑')+' 上的客户端，Chrome 扩展不用这一步。';},reset(){generation++;code='';listKey='';pending=undefined;created=undefined;$('#browser-connection-code').value='';$('#browser-pairing-created').hidden=true;$('#browser-pairings').replaceChildren();}};
}
