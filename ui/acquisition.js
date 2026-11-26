/* Full-text controls share the existing forms, queue and reader. */
const sourceLabels={openalex:'OpenAlex',unpaywall:'Unpaywall',europepmc:'Europe PMC',scihub:'Sci-Hub',ablesci:'科研通'};
window.sourceLabel=id=>sourceLabels[id]||id;
const sourceDescriptions={openalex:'开放版本与仓储全文',unpaywall:'按 DOI 查找开放版本',europepmc:'生命科学与医学全文',scihub:'按已配置镜像查找'};
let sourceRows=[],clearOpenalex=false;
window.fillSources=(p,accountId)=>{
  const enabled=p.fulltextSources||['openalex','unpaywall','europepmc','scihub'];
  sourceRows=[...enabled,...Object.keys(sourceDescriptions).filter(s=>!enabled.includes(s))].map(id=>({id,enabled:enabled.includes(id)}));
  clearOpenalex=false;drawSources();$('#clear-openalex-key').disabled=!!accountId||!state.openalexKeyConfigured;
  $('#source-config-hint').textContent=state.openalexKeyConfigured?'OpenAlex 已配置':'';
};
function drawSources(){
  $('#source-order').innerHTML=sourceRows.map((s,i)=>`<div class="source-row"><span class="source-position">${i+1}</span><label class="check"><input type="checkbox" data-source="${s.id}" ${s.enabled?'checked':''}><span>${sourceLabels[s.id]}<small>${sourceDescriptions[s.id]}</small></span></label><div class="source-move"><button type="button" data-move="${i}" data-direction="-1" aria-label="上移 ${sourceLabels[s.id]}" ${i===0?'disabled':''}>↑</button><button type="button" data-move="${i}" data-direction="1" aria-label="下移 ${sourceLabels[s.id]}" ${i===sourceRows.length-1?'disabled':''}>↓</button></div></div>`).join('');
}
$('#source-order').onchange=e=>{if(e.target.dataset.source)sourceRows.find(s=>s.id===e.target.dataset.source).enabled=e.target.checked;};
$('#source-order').onclick=e=>{const b=e.target.closest('[data-move]');if(!b)return;const i=Number(b.dataset.move),n=i+Number(b.dataset.direction);[sourceRows[i],sourceRows[n]]=[sourceRows[n],sourceRows[i]];drawSources();$('#save-message').textContent='有未保存的更改';};
$('#clear-openalex-key').onclick=()=>{clearOpenalex=true;$('#settings-form [name=openalexApiKey]').value='';$('#source-config-hint').textContent='保存后清除';$('#save-message').textContent='有未保存的更改';};
window.collectSources=patch=>{patch.fulltextSources=sourceRows.filter(s=>s.enabled).map(s=>s.id);if(clearOpenalex&&!$('#settings-scope').value)patch.openalexApiKey='';};
window.updateSourceRoute=()=>{
  if(!state)return;const account=state.accounts.find(a=>a.id===$('#request-account').value);const p={...state.preferences,...account?.preferences};
  const auto=$('#request-mode').value==='acquire'&&$('#request-kind').value==='article';
  $('#request-mode').disabled=$('#request-kind').value!=='article';
  $('#source-route').textContent=auto?['本地文件',...(p.fulltextSources||[]).map(s=>sourceLabels[s]),...(p.fulltextFallback?['科研通求助']:[])].join(' → '):'查询科研通报价；发布遵循自动发布开关与积分上限。';
  renderQueryStatus();
};
$('#request-mode').onchange=window.updateSourceRoute;$('#request-kind').onchange=window.updateSourceRoute;
document.addEventListener('ablesci-state',()=>{window.updateSourceRoute();if(!sourceRows.length)window.fillSources(state.preferences,'');});
const attemptsHTML=t=>`<details class="detail-section source-attempts"><summary>获取过程 · ${t.attempts?.length||0} 个来源</summary>${(t.attempts||[]).map(a=>`<div class="attempt-row"><strong>${E(sourceLabels[a.source]||a.source)}</strong><span>${E(a.message)}</span></div>`).join('')}</details>`;
window.addSourceAttempts=t=>{if(t.attempts?.length)$('#task-detail').insertAdjacentHTML('beforeend',attemptsHTML(t));};
window.showFulltextTask=(t,open)=>{
  $('#task-detail').innerHTML=`<h3 class="detail-title">${E(t.title)}</h3><div class="meta"><span class="badge ${statusStyle(t.status)}">${E(statuses[t.status])}</span>${t.doi?`<span>${E(t.doi)}</span>`:''}</div><p class="field-hint">${E(t.acquisitionMessage)}</p>${t.files.map(f=>`<div class="file-row"><strong>${E(f.name||'全文 PDF')}</strong><div class="meta"><span>${E(sourceLabels[f.source]||f.source)}</span><span>${E(f.version||'版本未标注')}</span><span>${f.identityCheck?.status==='matched'?'文献身份已匹配':'文献身份待核对'}</span></div><p class="path field-hint">${E(f.path)}</p><div class="file-actions" data-file="${E(f.id)}"><button data-action="read">阅读正文</button><button data-action="save">另存文件</button></div></div>`).join('')}<div id="read-output"></div>${attemptsHTML(t)}${['not_found','needs_account'].includes(t.status)?`<button type="button" data-acquire-again="${E(t.id)}">重新获取</button>`:''}`;
  if(open&&!$('#task-dialog').open)$('#task-dialog').showModal();
};
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-read-fulltext],[data-acquire-again]');if(!b)return;
  if(b.dataset.readFulltext){const t=state.tasks.find(t=>t.id===b.dataset.readFulltext);showTask(t.id);$('#task-detail [data-action=read]')?.click();}
  if(b.dataset.acquireAgain){const t=state.tasks.find(t=>t.id===b.dataset.acquireAgain);run(b,async()=>{await call('acquire',{keyword:t.doi||t.keyword,accountId:$('#request-account').value});showTask(t.id,false);});}
});
