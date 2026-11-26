/* One local service is shared by this page and the MCP tools. */
const $ = s => document.querySelector(s);
const token = $('meta[name="local-token"]').content;
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const E = escapeHTML;
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
const statusStyle = status => ['ready','uploaded','finished','accepted'].includes(status)?'ok':['not_found','needs_account','draft','unknown'].includes(status)?'warn':['publish_unknown','rejected'].includes(status)?'error':['closed'].includes(status)?'muted':'';
const statuses = {ready:'全文已就绪',acquiring:'正在获取',not_found:'未取得全文',needs_account:'待连接求助账号',draft:'待发布',publishing:'发布中',publish_unknown:'发布待核实',waiting:'求助中',uploaded:'有应助文件',finished:'已完成',closed:'已关闭',rejected:'已驳回',reported:'举报中',unknown:'待检查'};
const actions = {acquire:'获取全文',query:'查询文献',publish:'发布求助',refresh:'检查求助',sync:'同步记录',download:'下载文件',accept:'采纳文件',message:'发送留言',sign:'签到',profile:'更新账号',urgent_quote:'置顶报价',urgent:'紧急置顶'};
const jobs = {queued:'等待执行',running:'正在执行',done:'已完成',failed:'未完成',unknown:'结果待核实'};
const speeds = {normal:'普通下载',free_first:'高速优先（仅免费）',paid_allowed:'高速优先 · 可扣2分'};
const acceptances = {manual:'手动采纳',after_download:'完整下载后采纳',after_verified:'核对论文正确后采纳'};
let state, selectedTask, detailSignature='', loadedSettings = false, loginSession = '', loginAccount = '', loginTimer, toastTimer, refreshing = false;
let queryJobId='',querySending=false,queryKeyword='';
let connectionExpired=false,reconnecting=false;
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') || (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark':'light');
function applyThemeTokens(tokens){for(const [key,value] of Object.entries(tokens||{})){if(typeof value!=='string'||value.length>500)continue;const property=key.startsWith('--magpie-')?key:`--magpie-${key}`;if(/^--magpie-[\w-]+$/.test(property))document.documentElement.style.setProperty(property,value);}}
try { applyThemeTokens(JSON.parse(decodeURIComponent(escape(atob(params.get('tokens') || ''))))); } catch {}
window.addEventListener('message',event=>{const message=event.data;if(event.source!==window.parent||event.source===window||message?.magpie!==1||message.event!=='theme')return;applyThemeTokens(message.data?.tokens);if(typeof message.data?.dark==='boolean')document.documentElement.dataset.theme=message.data.dark?'dark':'light';});

async function request(path, body) {
  const r = await fetch(path,{method:body?'POST':'GET',headers:{'x-ablesci-token':token,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const result=await r.json();
  if(r.status===401&&result.code==='LOCAL_TOKEN_INVALID'){
    connectionExpired=true;$('#refresh').title='重新连接';$('#refresh').setAttribute('aria-label','重新连接');
    if(!params.has('_reconnect')&&!reconnecting){reconnecting=true;const url=new URL(location.href);url.searchParams.set('_reconnect','1');location.replace(url.href);}
    throw new Error('页面连接已失效，正在重新连接；若未恢复，请点击右上角重新连接。');
  }
  if(!r.ok)throw new Error(result.error||'本地服务连接失败');return result;
}
async function call(action,args={}) { const result=await request('/api/call',{action,args});if(result.id&&result.status)toast(`${actions[action]||'操作'}已排队，可在“最近操作”查看结果`);await refresh();return result; }
function toast(message){const notification=$('#toast');notification.textContent=message;notification.hidden=false;notification.showPopover?.();clearTimeout(toastTimer);toastTimer=setTimeout(()=>{notification.hidePopover?.();notification.hidden=true;},5000);}
async function run(button,fn){if(button)button.disabled=true;try{return await fn();}catch(e){toast(e.message);}finally{if(button)button.disabled=false;}}
function optionList(map,value){return Object.entries(map).map(([k,v])=>`<option value="${E(k)}" ${k===value?'selected':''}>${E(v)}</option>`).join('');}
function accountOptions(current,empty='请选择账号'){return `<option value="">${empty}</option>`+state.accounts.filter(a=>a.enabled).map(a=>`<option value="${E(a.id)}" ${a.id===current?'selected':''}>${E(a.label)}</option>`).join('');}
function tab(name){if(!['papers','supplements','accounts','settings'].includes(name))name='papers';document.querySelectorAll('.tab').forEach(s=>s.hidden=s.id!==name);document.querySelectorAll('nav button').forEach(b=>{b.classList.toggle('active',b.dataset.tab===name);b.setAttribute('aria-pressed',String(b.dataset.tab===name));});history.replaceState(null,'','#'+name);window.scrollTo(0,0);}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>tab(b.dataset.tab));tab(location.hash.slice(1));
window.addEventListener('hashchange',()=>tab(location.hash.slice(1)));
async function refresh(){if(refreshing)return;refreshing=true;try{state=await request('/api/state');$('#connection').textContent='本地服务已连接';$('#connection').dataset.state='connected';render();if(params.has('_reconnect')){params.delete('_reconnect');const url=new URL(location.href);url.searchParams.delete('_reconnect');history.replaceState(null,'',url.href);toast('已重新连接。刚才未执行的操作，请重新提交。');}}catch(e){$('#connection').textContent=connectionExpired?'请重新连接':'连接中断';$('#connection').dataset.state='error';throw e;}finally{refreshing=false;}}
function render(){
  $('#task-count').textContent=state.tasks.length;$('#account-count').textContent=state.accounts.length;
  $('#task-count').dataset.empty=String(!state.tasks.length);$('#account-count').dataset.empty=String(!state.accounts.length);
  const old=$('#request-account').value||state.preferences.defaultAccountId;$('#request-account').innerHTML=accountOptions(old);
  $('#sync').disabled=!state.accounts.some(a=>a.enabled);
  if(!loadedSettings){fillSettings();fillRequestDefaults();loadedSettings=true;requestAnimationFrame(()=>window.scrollTo(0,0));}
  renderTasks();renderAccounts();
  renderQueryStatus();
  const active=state.jobs.filter(j=>['queued','running'].includes(j.status));$('#job-count').textContent=active.length?`· ${active.length} 项进行中`:'';
  $('#job-list').innerHTML=state.jobs.slice(0,20).map(j=>`<div class="job"><span>${E(actions[j.action]||j.action)}</span><span class="${['unknown','failed'].includes(j.status)?'error-text':''}">${E(jobs[j.status])} · ${E(j.message)}</span><small>${new Date(j.createdAt).toLocaleString('zh-CN')}</small></div>`).join('')||'<p class="hint">操作进度会显示在这里。</p>';
  if($('#task-dialog').open&&selectedTask&&JSON.stringify(state.tasks.find(t=>t.id===selectedTask))!==detailSignature&&!document.activeElement?.matches('#task-dialog input,#task-dialog textarea,#task-dialog select'))showTask(selectedTask,false);
  document.dispatchEvent(new Event('ablesci-state'));
}
function renderTasks(){const query=$('#filter').value.toLowerCase();const tasks=state.tasks.filter(t=>(t.title+' '+t.doi).toLowerCase().includes(query));
  $('#task-list').innerHTML=tasks.map(t=>`<article class="paper"><span class="paper-symbol">${icon(t.files.some(f=>f.path)?'download':'paper')}</span><div><h3>${E(t.title)}</h3><div class="meta"><span class="badge ${statusStyle(t.status)}">${E(statuses[t.status]||t.status)}</span><span>${t.kind==='supplement'?'补充材料':'论文正文'}</span><span>${E((t.source&&(window.sourceLabel?.(t.source)||t.source))||state.accounts.find(a=>a.id===t.accountId)?.label||'无需账号')}</span>${t.point?`<span>${E(t.point)} 积分</span>`:''}${t.doi?`<span>${E(t.doi)}</span>`:''}${t.files.some(f=>f.path)?'<span>已保存到本机</span>':''}</div></div><div class="paper-actions"><button data-open="${E(t.id)}">查看详情</button>${t.status==='ready'?`<button data-read-fulltext="${E(t.id)}">阅读正文</button>`:''}${t.assistId?`<button data-refresh="${E(t.id)}">检查</button>`:''}</div></article>`).join('')||`<div class="empty"><span class="empty-symbol">${icon(query?'search':'paper')}</span><strong>${query?'没有匹配的文献':'你的文献，从这里开始'}</strong><p>${query?'试试其他标题或 DOI。':'输入文献信息，先尝试获取现成全文。'}</p>${!query&&!state.accounts.length?'<button data-add-account>添加求助账号</button>':''}</div>`;
}
$('#filter').oninput=renderTasks;
function fillRequestDefaults(){const a=state.accounts.find(a=>a.id===$('#request-account').value);const p={...state.preferences,...a?.preferences};$('#request-kind').value=p.kind;$('#request-note').value=p.note;$('#request-remark').value=p.remark;window.updateSourceRoute?.();}
$('#request-account').onchange=fillRequestDefaults;
$('#task-list').onclick=e=>{const b=e.target.closest('button');if(!b)return;if(b.hasAttribute('data-add-account'))openLogin();if(b.dataset.open)showTask(b.dataset.open);if(b.dataset.refresh)run(b,()=>call('refresh',{taskId:b.dataset.refresh}));};
$('#refresh').onclick=e=>connectionExpired?location.reload():run(e.currentTarget,refresh);
$('#sync').onclick=e=>run(e.currentTarget,()=>call('sync',{accountId:$('#request-account').value||state.preferences.defaultAccountId}));
function renderQueryStatus(){
  const job=state?.jobs.find(j=>j.id===queryJobId);const busy=querySending||['queued','running'].includes(job?.status);const button=$('#request-form button[type=submit]');button.disabled=busy;button.textContent=busy?'正在查询…':$('#request-mode').value==='acquire'&&$('#request-kind').value==='article'?'获取全文':'查询文献';
  const status=$('#query-status');if(querySending){status.hidden=false;status.classList.remove('error-text');status.textContent='正在提交查询…';return;}if(!job)return;
  status.hidden=false;status.classList.toggle('error-text',['failed','unknown'].includes(job.status));
  if(['queued','running'].includes(job.status))status.textContent=job.action==='acquire'?job.message:job.status==='queued'?'查询已排队，正在等待处理…':'正在查询科研通文献信息和所需积分…';
  else if(job.status==='done'){const task=job.result?.task;status.textContent=job.action==='acquire'?(task?.acquisitionMessage||'全文获取已完成，可查看文献详情。'):task?`${task.title}：${job.result.reused?'已找到本地记录':task.status==='draft'?'已生成待发布草稿':'查询完成'}，可在下方查看详情。`:'查询完成，可在下方查看结果。';if(!['not_found','needs_account'].includes(job.result?.status)&&$('#keyword').value===queryKeyword)$('#keyword').value='';queryKeyword='';}
  else status.textContent=`查询未完成：${job.message}。输入已保留，可修改后重试。`;
}
$('#request-form').onsubmit=async e=>{
  e.preventDefault();if(querySending||state?.jobs.some(j=>j.id===queryJobId&&['queued','running'].includes(j.status)))return;
  const args=Object.fromEntries(new FormData(e.currentTarget));queryKeyword=args.keyword;queryJobId='';querySending=true;renderQueryStatus();
  try{const result=await request('/api/call',{action:$('#request-mode').value==='acquire'&&args.kind==='article'?'acquire':'query',args});queryJobId=result.id;querySending=false;$('#query-status').textContent='查询已排队，正在等待结果…';await refresh();}
  catch(error){querySending=false;const status=$('#query-status');status.hidden=false;status.classList.add('error-text');status.textContent=`查询未完成：${error.message}`;}
  finally{renderQueryStatus();}
};
function renderAccounts(){
  $('#account-list').innerHTML=state.accounts.map(a=>`<article class="account"><div class="account-header"><span class="avatar" aria-hidden="true">${E(Array.from(a.label||'研')[0])}</span><div class="account-identity"><div class="account-title">${E(a.label)}${a.id===state.preferences.defaultAccountId?'<span class="badge">默认</span>':''}<span class="badge ${!a.enabled?'muted':a.status==='expired'?'error':'ok'}">${!a.enabled?'已停用':a.status==='expired'?'需重新登录':'已登录'}</span></div><div class="meta"><span>UID ${E(a.uid)}</span><span>${E(a.name||a.email)}</span></div></div><div class="account-points"><strong>${E(a.points??'—')}</strong><span>可用积分</span></div></div><div class="meta">${E(a.lastSignDate?`最近签到：${a.lastSignDate} ${a.lastSignMessage||''}`:'尚无本地签到记录')}</div>${a.lastError?`<p class="error-text field-hint">${E(a.lastError)}</p>`:''}<div class="account-bottom"><label class="check"><input type="checkbox" data-auto-sign="${E(a.id)}" ${a.autoSign?'checked':''}>每日自动签到</label><div class="account-actions" data-account="${E(a.id)}"><button data-action="profile" ${!a.enabled?'disabled':''}>更新积分</button><button data-action="sign" ${!a.enabled?'disabled':''}>签到</button><button data-action="edit">编辑</button><button data-action="preferences" ${!a.enabled?'disabled':''}>账号习惯</button><button data-action="relogin">重新登录</button></div></div></article>`).join('')||`<div class="empty"><span class="empty-symbol">${icon('person')}</span><strong>连接你的科研通账号</strong><p>支持微信扫码与密码登录。<br>多个账号，各自保留偏好与文献记录。</p><button data-add-account>添加第一个账号</button></div>`;
}
$('#account-list').onchange=e=>{if(e.target.dataset.autoSign)run(e.target,()=>call('account_update',{accountId:e.target.dataset.autoSign,autoSign:e.target.checked}));};
$('#account-list').onclick=e=>{const b=e.target.closest('button');if(!b)return;if(b.hasAttribute('data-add-account')){openLogin();return;}const accountId=b.closest('[data-account]').dataset.account;const a=state.accounts.find(a=>a.id===accountId);
  if(b.dataset.action==='relogin'){openLogin(a);return;}
  if(b.dataset.action==='edit'){showAccountEditor(a);return;}
  if(b.dataset.action==='preferences'){tab('settings');fillSettings(accountId);return;}
  if(b.dataset.action==='points'){openPoints(accountId);return;}
  run(b,()=>call(b.dataset.action,{accountId}));
};
function showAccountEditor(a){const dialog=$('#account-dialog');$('#account-edit-form').dataset.id=a.id;$('#account-name').value=a.label;$('#account-enabled').checked=a.enabled;$('#account-default').checked=state.preferences.defaultAccountId===a.id;dialog.showModal();}
$('#account-edit-form').onsubmit=e=>{e.preventDefault();const f=e.currentTarget;run(e.submitter,async()=>{await call('account_update',{accountId:f.dataset.id,label:$('#account-name').value,enabled:$('#account-enabled').checked});if($('#account-default').checked&&$('#account-enabled').checked)await call('settings',{patch:{defaultAccountId:f.dataset.id}});$('#account-dialog').close();fillSettings();});};
function fillSettings(accountId=''){
  $('#settings-scope').innerHTML='<option value="">所有账号的默认习惯</option>'+state.accounts.filter(a=>a.enabled).map(a=>`<option value="${E(a.id)}" ${a.id===accountId?'selected':''}>${E(a.label)} · 独立设置</option>`).join('');
  const a=state.accounts.find(a=>a.id===accountId);const p={...state.preferences,...a?.preferences};$('#default-account').innerHTML=accountOptions(p.defaultAccountId,'暂不指定');
  for(const el of $('#settings-form').elements){if(!el.name||!(el.name in p))continue;if(el.type==='checkbox')el.checked=p[el.name];else el.value=el.name==='scihubMirrors'?(p[el.name]||[]).join('\n'):p[el.name];el.disabled=!!accountId&&['defaultAccountId','downloadDirectory','proxy','unpaywallEmail','openalexApiKey','scihubMirrors'].includes(el.name);}
  $('#data-dir').textContent=`本地数据：${state.dataDirectory}`;$('#reset-account-prefs').hidden=!accountId;
  $('#urgent-defaults').open=p.autoUrgent;updateUrgentSummary();$('#save-message').textContent=accountId?'仅用于此账号':'设置保存在这台电脑';
  window.fillSources?.(p,accountId);
}
function updateUrgentSummary(){const form=$('#settings-form');$('#urgent-summary').textContent=`${form.elements.urgentAfterMinutes.value} 分钟 · ${form.elements.maxUrgentPoints.value} 分`;}
$('#settings-form').oninput=()=>{$('#save-message').textContent='有未保存的更改';updateUrgentSummary();};
$('#settings-form').onchange=e=>{if(e.target.name==='autoUrgent')$('#urgent-defaults').open=e.target.checked;};
document.addEventListener('invalid',event=>{let ancestor=event.target.parentElement;while(ancestor){if(ancestor instanceof HTMLDetailsElement)ancestor.open=true;ancestor=ancestor.parentElement;}},true);
$('#settings-scope').onchange=e=>fillSettings(e.target.value);
$('#settings-form').onsubmit=e=>{e.preventDefault();const form=e.currentTarget;run(e.submitter,async()=>{const patch={};for(const el of form.elements){if(!el.name||el.disabled)continue;patch[el.name]=el.type==='checkbox'?el.checked:el.type==='number'?Number(el.value):el.name==='scihubMirrors'?el.value.split(/\s+/).filter(Boolean):el.value;}if(!patch.openalexApiKey)delete patch.openalexApiKey;window.collectSources?.(patch);await call('settings',{accountId:$('#settings-scope').value,patch});if(!$('#keyword').value)fillRequestDefaults();$('#save-message').textContent='已保存';toast('默认习惯已保存');});};
$('#reset-account-prefs').onclick=e=>run(e.currentTarget,async()=>{const id=$('#settings-scope').value;await call('settings',{accountId:id,reset:true});fillSettings(id);toast('此账号已恢复全局默认');});

function openLogin(a){clearTimeout(loginTimer);loginSession='';loginAccount=a?.id||'';$('#login-label').value=a?.label||'';$('#login-message').textContent='';$('#qr-box').innerHTML=`${icon('qr')}<span>点击生成二维码<br>使用微信扫码登录</span>`;$('#password-form').reset();$('#captcha-panel').hidden=true;setMode('wechat');$('#login-dialog').showModal();}
function setMode(mode){clearTimeout(loginTimer);loginSession='';$('#qr-panel').hidden=mode!=='wechat';$('#password-form').hidden=mode!=='password';$('#wechat-mode').classList.toggle('active',mode==='wechat');$('#password-mode').classList.toggle('active',mode==='password');$('#wechat-mode').setAttribute('aria-pressed',String(mode==='wechat'));$('#password-mode').setAttribute('aria-pressed',String(mode==='password'));$('#login-message').textContent='';}
$('#add-account').onclick=()=>openLogin();$('#wechat-mode').onclick=()=>setMode('wechat');$('#password-mode').onclick=()=>setMode('password');
$('#login-dialog').onclose=()=>{clearTimeout(loginTimer);loginSession='';$('#password-form').reset();};
$('#qr-start').onclick=e=>run(e.currentTarget,async()=>{clearTimeout(loginTimer);$('#login-message').textContent='正在向科研通获取二维码…';const result=await call('login_start',{method:'wechat',label:$('#login-label').value,accountId:loginAccount});if(!$('#login-dialog').open||$('#qr-panel').hidden)return;loginSession=result.sessionId;const img=new Image();img.alt='科研通微信登录二维码';img.src=result.qrImage;$('#qr-box').replaceChildren(img);$('#login-message').textContent='请使用微信扫码并确认登录';loginTimer=setTimeout(pollLogin,2500);});
async function pollLogin(){const id=loginSession;if(!id||!$('#login-dialog').open)return;try{const r=await call('login_poll',{sessionId:id});if(id!==loginSession)return;if(r.status==='done'){loggedIn();return;}$('#login-message').textContent=r.message||'等待微信扫码确认';loginTimer=setTimeout(pollLogin,3000);}catch(e){$('#login-message').textContent=e.message;}}
function loggedIn(){toast('科研通账号已保存到本机');$('#login-dialog').close();fillSettings();tab('accounts');}
$('#password-form').onsubmit=e=>{e.preventDefault();const form=e.currentTarget;run(e.submitter,async()=>{try{if(!loginSession){const s=await call('login_start',{method:'password',label:$('#login-label').value,accountId:loginAccount});loginSession=s.sessionId;}const values=Object.fromEntries(new FormData(form));const r=await call('login_password',{sessionId:loginSession,...values});form.elements.password.value='';if(r.status==='done'){loggedIn();return;}$('#login-message').textContent=r.message;if(r.needsCaptcha){const c=await call('captcha',{sessionId:loginSession});$('#captcha-image').src=c.image;$('#captcha-panel').hidden=false;}}catch(e){$('#login-message').textContent=e.message;throw e;}});};
$('#captcha-image').onclick=()=>run(null,async()=>{$('#captcha-image').src=(await call('captcha',{sessionId:loginSession})).image;});

function showTask(id,open=true){
  const t=state.tasks.find(t=>t.id===id);if(!t)return;selectedTask=id;detailSignature=JSON.stringify(t);const p={...state.preferences,...state.accounts.find(a=>a.id===t.accountId)?.preferences};
  if(t.acquisition&&['ready','acquiring','not_found','needs_account'].includes(t.status)){window.showFulltextTask(t,open);return;}
  $('#task-detail').innerHTML=`<h3 class="detail-title">${E(t.title)}</h3><div class="meta"><span class="badge ${statusStyle(t.status)}">${E(statuses[t.status])}</span><span>${E(t.doi)}</span><span>${t.point||'—'} 积分</span></div>
    ${t.assistId?`<p><a href="https://www.ablesci.com/assist/detail?id=${encodeURIComponent(t.assistId)}" target="_blank" rel="noreferrer">在科研通查看 ↗</a></p><button data-action="refresh">检查最新状态</button>`:''}
    ${t.status==='draft'?`<form id="publish-form" class="detail-section"><label>文献说明<textarea name="note">${E(t.note)}</textarea></label><label>备注<textarea name="remark">${E(t.remark)}</textarea></label><p class="field-hint">发布前再次预检积分，账号悬赏上限 ${p.maxPoints} 分。</p><button class="primary">发布求助</button></form>`:''}
    ${t.status==='publish_unknown'?'<p class="error-text">发布可能已经成功。先同步记录核实，再关联求助编号。</p><form id="associate-form"><label>核实后的科研通求助编号<input name="assistId" required></label><button>关联已有求助</button></form>':''}
    <details class="detail-section"><summary>此文献的下载与采纳设置</summary><form id="task-settings-form"><label>下载方式<select name="speed">${optionList(speeds,t.speed||p.speed)}</select></label><p class="field-hint">≥500 积分免费高速；低于 500 时，每文件首次高速下载 2 积分，同文件重复不再扣分。</p><label>采纳方式<select name="acceptance">${optionList(acceptances,t.acceptance||p.acceptance)}</select></label><label class="check"><input name="autoDownload" type="checkbox" ${t.autoDownload?'checked':''}>发现文件自动下载</label><label class="check"><input name="monitor" type="checkbox" ${t.monitor?'checked':''} ${!t.assistId?'disabled':''}>持续检查求助进度</label><button>保存本篇设置</button></form></details>
    <div class="detail-section"><h3>应助文件</h3>${t.files.length?t.files.map(f=>`<div class="file-row"><strong>${E(f.name)}</strong><div class="meta"><span>${E(f.size)}</span><span>${E(f.status)}</span><span>${f.path?'已下载到本机':'尚未下载'}</span>${f.verified?'<span>已核对论文</span>':''}</div>${f.downloadPolicy?`<p class="field-hint">${E(f.downloadPolicy.reason)}</p>`:''}${f.downloadError?`<p class="error-text">${E(f.downloadError)}</p>`:''}${f.path?`<p class="field-hint path">${E(f.path)}</p>`:''}<div class="file-actions" data-file="${E(f.id)}"><button data-action="download">${f.path?'检查本地文件':'下载到本机'}</button>${f.path?'<button data-action="save">另存文件</button><button data-action="read">阅读正文</button><button data-action="verify">记录核对结果</button>':''}<button data-action="accept">采纳此文件</button></div></div>`).join(''):'<p class="hint">有应助文件后会显示在这里。</p>'}</div>
    <div id="read-output"></div>${t.assistId?`<div class="detail-section"><h3>留言</h3>${t.messages.map(m=>`<div class="message"><small>${E(m.author)}</small>${E(m.content)}${m.id?`<button data-reply="${E(m.id)}">回复</button>`:''}</div>`).join('')||'<p class="hint">暂无留言</p>'}<form id="message-form"><input type="hidden" name="replyId"><span id="reply-to" class="hint"></span><label>留言内容<textarea name="content" required maxlength="2000" rows="3"></textarea></label><button>发送留言</button></form></div>`:''}`;
  const settings=$('#task-settings-form');const urgentFields=document.createElement('div');urgentFields.innerHTML=`<label class="check"><input name="autoUrgent" type="checkbox" ${t.autoUrgent?'checked':''}>超时无文件自动紧急置顶</label><div class="form-row"><label>等待分钟<input name="urgentAfterMinutes" type="number" min="1" max="1440" value="${t.urgentAfterMinutes??p.urgentAfterMinutes}"></label><label>置顶小时<input name="urgentHours" type="number" min="1" max="48" value="${t.urgentHours??p.urgentHours}"></label></div><div class="form-row"><label>竞价积分（0 = 最低）<input name="urgentBidPoints" type="number" min="0" max="100000" value="${t.urgentBidPoints??p.urgentBidPoints}"></label><label>总费用上限<input name="maxUrgentPoints" type="number" min="0" max="${p.maxUrgentPoints}" value="${t.maxUrgentPoints??p.maxUrgentPoints}"></label></div>`;settings.insertBefore(urgentFields,settings.querySelector('button'));settings.parentElement.querySelector('summary').textContent='此文献的下载、采纳与紧急置顶设置';
  if(t.assistId){const urgentBox=document.createElement('div');urgentBox.className='detail-section';urgentBox.innerHTML=`<h3>紧急置顶</h3><p class="hint">${t.urgentStatus?`执行状态：${E(jobs[t.urgentStatus]||t.urgentStatus)}`:t.autoUrgent?`发布后等待 ${t.urgentAfterMinutes??p.urgentAfterMinutes} 分钟无文件时尝试`:'未开启自动置顶'}${t.urgentQuote?`；报价 ${t.urgentQuote.expectedCost} 积分（补悬赏 ${t.urgentQuote.extraPoints} + 竞价 ${t.urgentQuote.bidPoints} + ${t.urgentQuote.hours} 小时 × ${t.urgentQuote.hourlyPoints}）`:''}</p><div class="file-actions"><button data-action="urgent_quote">查询置顶费用</button><button data-action="urgent" ${['done','unknown','submitting'].includes(t.urgentStatus)?'disabled':''}>立即紧急置顶</button></div>`;settings.parentElement.after(urgentBox);}
  if(open&&!$('#task-dialog').open)$('#task-dialog').showModal();
  window.addSourceAttempts?.(t);
}
$('#task-detail').onsubmit=e=>{e.preventDefault();const f=e.target;const args={taskId:selectedTask,...Object.fromEntries(new FormData(f))};run(e.submitter,async()=>{if(f.id==='publish-form')await call('publish',args);if(f.id==='associate-form')await call('task_update',args);if(f.id==='task-settings-form'){for(const k of ['autoDownload','monitor','autoUrgent'])args[k]=f.elements[k].checked;for(const k of ['urgentAfterMinutes','urgentHours','urgentBidPoints','maxUrgentPoints'])args[k]=Number(args[k]);await call('task_update',args);toast('此文献设置已保存');}if(f.id==='message-form'){await call('message',{...args,confirm:true});f.elements.content.value='';}showTask(selectedTask,false);});};
$('#task-detail').onclick=e=>{const b=e.target.closest('button');if(!b||(!b.dataset.action&&!b.dataset.reply))return;if(b.dataset.reply){$('#message-form').elements.replyId.value=b.dataset.reply;$('#reply-to').textContent=`回复留言 ${b.dataset.reply}`;$('#message-form').elements.content.focus();return;}
  const fileId=b.closest('[data-file]')?.dataset.file;const taskId=selectedTask;run(b,async()=>{
    if(b.dataset.action==='read'){const r=await call('read',{taskId,fileId});const out=$('#read-output');out.innerHTML='<h3>正文摘取 · 前 5 页</h3>';const pre=document.createElement('pre');pre.textContent=r.pages?.map(p=>`第 ${p.page} 页\n${p.text}`).join('\n\n')||r.message;out.append(pre);if(r.needsOCR){const hint=document.createElement('p');hint.textContent='未提取到足够文字，可能是扫描件，需要 OCR。';out.append(hint);}return;}
    if(b.dataset.action==='save'){const r=await fetch(`/api/file?taskId=${encodeURIComponent(taskId)}&fileId=${encodeURIComponent(fileId)}`,{headers:{'x-ablesci-token':token}});if(!r.ok)throw new Error((await r.json()).error);const url=URL.createObjectURL(await r.blob());const a=document.createElement('a');a.href=url;a.download=state.tasks.find(t=>t.id===taskId).files.find(f=>f.id===fileId).name;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);return;}
    if(b.dataset.action==='verify'){const dialog=$('#verify-dialog');$('#verify-form').dataset.task=taskId;$('#verify-form').dataset.file=fileId;$('#verify-form').reset();dialog.showModal();return;}
    if(b.dataset.action==='accept'){const dialog=$('#accept-dialog');$('#accept-form').dataset.task=taskId;$('#accept-form').dataset.file=fileId;$('#accept-form').reset();dialog.showModal();return;}
    if(b.dataset.action==='urgent'){const t=state.tasks.find(t=>t.id===taskId);$('#urgent-confirm-text').textContent=t.urgentQuote?`上次报价 ${t.urgentQuote.expectedCost} 积分，提交前重新查询，以总费用上限为准。`:'提交前查询当前费用，超过设置的总费用上限则停止。';$('#urgent-form').dataset.task=taskId;$('#urgent-dialog').showModal();return;}
    await call(b.dataset.action,{taskId,fileId});
  });
};
$('#verify-form').onsubmit=e=>{e.preventDefault();const f=e.currentTarget;run(e.submitter,async()=>{await call('task_update',{taskId:f.dataset.task,fileId:f.dataset.file,verified:true,verificationNote:f.elements.verificationNote.value});$('#verify-dialog').close();showTask(selectedTask,false);});};
$('#accept-form').onsubmit=e=>{e.preventDefault();const f=e.currentTarget;run(e.submitter,async()=>{await call('accept',{taskId:f.dataset.task,fileId:f.dataset.file,note:f.elements.note.value,confirm:true});$('#accept-dialog').close();});};
$('#urgent-form').onsubmit=e=>{e.preventDefault();const f=e.currentTarget;run(e.submitter,async()=>{await call('urgent',{taskId:f.dataset.task,confirm:true});$('#urgent-dialog').close();});};
run(null,refresh);setInterval(()=>{if(!document.hidden)void refresh().catch(()=>{});},4000);
