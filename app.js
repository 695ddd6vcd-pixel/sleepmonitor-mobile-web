'use strict';
const $=id=>document.getElementById(id);
let stream, context, timer, current, starting=false, generation=0, activeTab='monitor';
let dbPromise, keyPromise, memory=[];
function database(){
  if(!dbPromise) dbPromise=new Promise((resolve,reject)=>{
    const r=indexedDB.open('sleep-monitor-web',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('vault');
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
  return dbPromise;
}
async function op(mode,fn){
  const db=await database();
  return new Promise((resolve,reject)=>{
    const t=db.transaction('vault',mode),r=fn(t.objectStore('vault'));
    let value;r.onsuccess=()=>{value=r.result};
    t.oncomplete=()=>resolve(value);t.onerror=()=>reject(t.error);t.onabort=()=>reject(t.error);
  });
}
function key(){
  if(!keyPromise) keyPromise=(async()=>{
    let k=await op('readonly',s=>s.get('key'));
    if(!k){k=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);await op('readwrite',s=>s.put(k,'key'))}
    return k;
  })();
  return keyPromise;
}
async function readRecords(){
  const box=await op('readonly',s=>s.get('records'));
  if(!box)return [];
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:box.iv},await key(),box.data);
  return JSON.parse(new TextDecoder().decode(plain));
}
async function saveRecords(records){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},await key(),new TextEncoder().encode(JSON.stringify(records)));
  await op('readwrite',s=>s.put({iv,data},'records'));
}
function tab(id){
  activeTab=id;
  document.querySelectorAll('.panel').forEach(p=>p.hidden=p.id!==id);
  document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('active',b.dataset.tab===id));
  if(id==='history')renderHistory();
}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>tab(b.dataset.tab));
function format(ms){const s=Math.floor(ms/1000);return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}
function renderResult(n,persisted){
  const box=$('result');box.replaceChildren();box.hidden=false;
  const h=document.createElement('h2');h.textContent='本次检查摘要';box.append(h);
  const p=document.createElement('p');p.textContent='时长 '+format(n.durationMs)+' · 声音峰值 '+n.peaks+' 段 · 平均 '+n.meanDb.toFixed(1)+' dBFS';box.append(p);
  const note=document.createElement('p');note.className='muted';
  note.textContent=(n.sharing?'检测到声音，无法确认来源。':'声音来源未识别。')+' 网页仅测相对音量，无法判定鼾声。'+(persisted?' 已加密保存在本机。':' 本次摘要仅在当前页面内保留。');box.append(note);
  const exp=document.createElement('p');exp.textContent='下次可保持手机位置和环境一致，比较声音峰值变化。';box.append(exp);
}
async function renderHistory(){
  const root=$('entries');root.replaceChildren();
  let records=[];try{records=await readRecords()}catch(e){root.textContent='无法读取加密记录。';return}
  records=[...memory,...records].sort((a,b)=>b.startedAt-a.startedAt);
  if(!records.length){root.textContent='暂无检查记录。完成一次检查后会显示在这里。';return}
  for(const n of records){
    const card=document.createElement('div');card.className='card';
    const h=document.createElement('h2');h.textContent=new Date(n.startedAt).toLocaleString();card.append(h);
    const p=document.createElement('p');p.textContent='检查 '+format(n.durationMs)+' · 声音峰值 '+n.peaks+' 段';card.append(p);
    const b=document.createElement('button');b.textContent='查看摘要';b.onclick=()=>{tab('monitor');renderResult(n,!memory.includes(n))};card.append(b);root.append(card);
  }
}
function release(){
  if(timer){clearInterval(timer);timer=null}
  if(stream){stream.getTracks().forEach(t=>{t.onended=null;t.stop()});stream=null}
  if(context){const c=context;context=null;c.close().catch(()=>{})}
}
async function stop(reason='已停止'){
  generation++;starting=false;
  const n=current;current=null;release();
  $('start').disabled=!supported;$('stop').disabled=true;$('sharing').disabled=false;
  $('fill').style.width='0%';$('level').textContent='— dBFS';
  $('permission').textContent='已停止';$('status').textContent=reason;
  if(!n)return;
  n.durationMs=Date.now()-n.startedAt;n.meanDb=n.count?n.sumDb/n.count:-120;
  delete n.sumDb;delete n.count;
  let saved=false;
  try{const records=await readRecords();await saveRecords([n,...records].slice(0,365));saved=true}
  catch(e){memory.unshift(n)}
  renderResult(n,saved);
}
async function start(){
  if(starting||current||!supported)return;
  starting=true;const token=++generation;
  $('start').disabled=true;$('stop').disabled=false;$('sharing').disabled=true;
  $('status').textContent='等待麦克风授权…';
  let incoming;
  try{
    incoming=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false},video:false});
    if(token!==generation){incoming.getTracks().forEach(t=>t.stop());return}
    stream=incoming;const AC=window.AudioContext||window.webkitAudioContext;context=new AC();await context.resume();
    if(token!==generation)return;
    if(context.state!=='running')throw Error('音频上下文未启动');
    const analyser=context.createAnalyser();analyser.fftSize=1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const buf=new Float32Array(analyser.fftSize);
    current={startedAt:Date.now(),sharing:$('sharing').checked,peaks:0,count:0,sumDb:0,ambient:-70,above:false};
    $('result').hidden=true;$('permission').textContent='采集中';$('status').textContent='前台采集中，切换页面或锁屏会停止。';
    stream.getTracks().forEach(t=>t.onended=()=>stop('麦克风已中断'));
    timer=setInterval(()=>{
      if(!current)return;
      if(!context||context.state!=='running'){stop('音频已中断');return}
      analyser.getFloatTimeDomainData(buf);let sum=0;for(const x of buf)sum+=x*x;
      const db=20*Math.log10(Math.max(0.000001,Math.sqrt(sum/buf.length)));
      const n=current;n.count++;n.sumDb+=db;
      if(n.count<=8)n.ambient=(n.ambient*(n.count-1)+db)/n.count;
      else {
        const high=db>Math.max(-38,n.ambient+12);
        if(high&&!n.above)n.peaks++;
        n.above=high;
        if(!high)n.ambient=.97*n.ambient+.03*db;
      }
      $('level').textContent=db.toFixed(1)+' dBFS';$('fill').style.width=Math.max(0,Math.min(100,(db+90)/90*100))+'%';
      $('elapsed').textContent=format(Date.now()-n.startedAt);$('peaks').textContent=n.peaks;
    },250);
    starting=false;
  }catch(e){
    if(token!==generation){incoming?.getTracks().forEach(t=>t.stop());return}
    await stop('授权或启动失败，请检查 Safari 的麦克风权限。');
    $('permission').textContent='未授权或不可用';
  }
}
const supported=window.isSecureContext&&!!navigator.mediaDevices?.getUserMedia&&!!(window.AudioContext||window.webkitAudioContext);
$('start').disabled=!supported;
if(!supported)$('status').textContent='需要通过可信 HTTPS 地址打开。';
$('start').onclick=start;$('stop').onclick=()=>stop();
document.addEventListener('visibilitychange',()=>{if(document.hidden&&(current||starting))stop('页面进入后台，采集已停止。')});
window.addEventListener('pagehide',()=>{generation++;release();current=null;starting=false});
$('clear').onclick=async()=>{
  if(!confirm('删除当前浏览器保存的全部检查摘要？此操作无法撤销。'))return;
  try{await op('readwrite',s=>s.delete('records'));memory=[];$('privacyStatus').textContent='本机摘要已删除。'}
  catch(e){$('privacyStatus').textContent='删除失败，请检查浏览器存储权限。'}
};
if('serviceWorker' in navigator&&window.isSecureContext)navigator.serviceWorker.register('./sw.js').catch(()=>{});
