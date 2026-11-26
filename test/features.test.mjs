import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent } from 'undici/index.js';
import { parsePointPage, syncPoints, pointStatistics, pointRange } from '../lib/points.mjs';
import { Supplements, attachment, extractPII, normalizeDOI, searchOptions } from '../lib/supplements.mjs';
import { Service } from '../lib/service.mjs';
const pii='S0017931026010112';
const ledgerHTML=(rows,total=1)=>`<span id="user-point-now">1,234</span><table><tbody>${rows.map(([time,delta,description,id])=>`<tr ${id?`data-key="${id}"`:''}><td>${time}</td><td>${delta}</td><td>${description}</td></tr>`).join('')||'<tr><td colspan="3">暂无数据</td></tr>'}</tbody></table><div class="pagination"><a href="/my/point?page=${total}">尾页</a></div>`;
test('积分解析保留重复交易，按北京时间汇总收入支出与分类',async()=>{
  const pages=[ledgerHTML([['2026-11-26 08:30:00','+10','每日签到'],['2026-11-26 08:30:00','+10','每日签到']],2),ledgerHTML([['2026-11-25 23:58:00','−2','高速下载'],['2026-11-24 00:00:00','-20','文献求助']],2)];const progress=[];
  const ledger=await syncPoints({request:async path=>pages[Number(new URL(path,'https://www.ablesci.com').searchParams.get('page'))-1]},{from:'2026-11-25',to:'2026-11-26'},async value=>progress.push(structuredClone(value)));
  const stats=pointStatistics(ledger,{from:'2026-11-25',to:'2026-11-26'});assert.equal(stats.income,20);assert.equal(stats.expense,2);assert.equal(stats.net,18);assert.equal(stats.count,3);assert.equal(stats.currentPoints,1234);assert.equal(stats.complete,true);assert.equal(stats.daily[0].date,'2026-11-25');assert.equal(stats.rows[2].category,'下载');assert.equal(new Set(ledger.rows.map(r=>r.key)).size,3);assert.equal(pointStatistics(ledger,{from:'2026-11-01',to:'2026-11-26'}).complete,false);
});
test('积分格式异常停止，跨页插入新交易不产生完整统计',async()=>{
  assert.throws(()=>parsePointPage(ledgerHTML([['2026-11-26 12:00:00','--','未知']])),/无法解析/);assert.throws(()=>pointRange({from:'2026-02-30',to:'2026-11-26'}));assert.equal(parsePointPage(ledgerHTML([])).rows.length,0);
  const first=ledgerHTML([['2026-11-26 10:00:00',10,'签到'],['2026-11-26 09:00:00',20,'应助']],2);const second=ledgerHTML([['2026-11-26 09:00:00',20,'应助']],2);let n=0,last;
  await assert.rejects(syncPoints({request:async()=>[first,second,ledgerHTML([['2026-11-26 11:00:00',5,'签到']],2)][n++]},{from:'2026-11-01',to:'2026-11-26'},async value=>{last=structuredClone(value);}),/流水发生变化/);assert.equal(last.complete,false);
});
test('PII、格式化PII和DOI规范化，附件范围严格对应出版社',()=>{
  assert.equal(extractPII('S0017-9310(26)01011-2'),pii);assert.equal(extractPII(encodeURIComponent(encodeURIComponent(`https://www.sciencedirect.com/science/article/pii/${pii}`))),pii);assert.equal(extractPII('https://www.sciencedirect.com/science/article/pii/0017931026010112'),pii);assert.equal(normalizeDOI('DOI: https://doi.org/10.1000/ABC(12)).'),'10.1000/abc(12)');assert.equal(attachment(pii,'2.docx').name,`1-s2.0-${pii}-mmc2.docx`);
  for(const id of ['../1.pdf','0.pdf','101.pdf','1.exe'])assert.throws(()=>attachment(pii,id));assert.throws(()=>searchOptions({keyword:pii,extensions:[]}));assert.throws(()=>searchOptions({keyword:pii,maximum:true}));
});
test('DOI失败仍查出版社跳转，标题歧义不会挑第一篇',async()=>{
  const client=new Supplements();client.metadata=async url=>{if(url.startsWith('https://linkinghub'))return {redirectPII:pii};throw new Error('timeout');};assert.equal((await client.resolve('10.1000/example')).pii,pii);
  client.metadata=async()=>({text:JSON.stringify({message:{items:[{title:['Exact paper title'],DOI:'10.1000/one','alternative-id':[pii]},{title:['Exact paper title'],DOI:'10.1000/two','alternative-id':['S0043135424017846']}]}})});
  const result=await client.resolve('Exact paper title');assert.equal(result.status,'ambiguous');assert.equal(result.pii,'');
});
test('出版社探测使用Range且无Cookie，403与网页不当作不存在',async()=>{
  const client=new Supplements();const mock=new MockAgent();mock.disableNetConnect();client.dispatcher=mock;
  const pool=mock.get('https://ars.els-cdn.com');
  try{
    for(const [id,status,body,expected] of [['1.pdf',206,'%PDF-fixture','found'],['2.pdf',404,'missing','missing'],['3.pdf',403,'denied','uncertain'],['4.pdf',200,'<html>denied</html>','uncertain']]){
      const file=attachment(pii,id);pool.intercept({path:new URL(file.url).pathname,headers:headers=>headers.range==='bytes=0-1023'&&!headers.cookie}).reply(status,body,{headers:{'content-range':'bytes 0-11/1234','content-type':'application/octet-stream'}});
      const row=await client.probe(file);assert.equal(row.status,expected);if(expected==='found')assert.equal(row.size,1234);
    }mock.assertNoPendingInterceptors();
  }finally{await mock.close();}
});
async function finish(service,action,args){const queued=await service.enqueue(action,args);for(let i=0;i<400;i++){const j=service.store.state.jobs.find(j=>j.id===queued.id);if(!['running','queued'].includes(j.status)){await service.store.chain;return j;}await new Promise(r=>setTimeout(r,5));}throw new Error('未完成');}
test('无账号也可查找下载补充材料，缓存复用并保留下载错误',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'magpie-supplement-'));let downloads=0;
  const fake={close(){},async search(input,progress){await progress({...input,pii,status:'done',files:[{...attachment(pii,'1.csv'),status:'found'},{...attachment(pii,'2.pdf'),status:'found'}],checked:2,total:2},'完成');},async downloadResponse(pii,id){downloads++;return new Response(id==='1.csv'?'value,result\n1,2':'<html>denied</html>',{headers:{'content-type':'application/octet-stream'}});}};
  const s=await new Service(dir,undefined,()=>fake).init({schedule:false});
  t.after(async()=>{s.close();await s.store.chain;await rm(dir,{recursive:true,force:true});});
  const search=await finish(s,'supplement_search',{keyword:pii});assert.equal(search.status,'done');const item=search.result.search;assert.equal(s.store.accounts.length,0);
  const j=await finish(s,'supplement_download',{searchId:item.id});assert.equal(j.status,'failed');assert.equal(await readFile(item.files[0].path,'utf8'),'value,result\n1,2');assert.match(item.files[1].downloadError,/网页/);assert.equal(item.files[1].path,undefined);
  const cached=await finish(s,'supplement_download',{searchId:item.id,fileIds:['1.csv']});assert.equal(cached.result.files[0].cached,true);assert.equal(downloads,2);assert.equal((await s.read({searchId:item.id,fileId:'1.csv'})).path,item.files[0].path);
  s.close();await s.store.chain;const restored=await new Service(dir,undefined,()=>fake).init({schedule:false});assert.equal(restored.store.state.supplements[0].files[0].path,item.files[0].path);restored.close();
});
test('积分读取绑定所选账号，快照只返回摘要且两个账号不混合',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'magpie-points-'));let selected;const s=await new Service(dir,cookies=>{selected=cookies;return {close(){},cookies(){return cookies;},async identity(uid){assert.equal(uid,'second');},async request(){return ledgerHTML([['2026-11-26 10:00:00',30,'签到']]);}};}).init({schedule:false});
  t.after(async()=>{s.close();await s.store.chain;await rm(dir,{recursive:true,force:true});});
  s.store.accounts=[{id:'a',uid:'first',enabled:true,cookies:{fixture:'first'}},{id:'b',uid:'second',enabled:true,cookies:{fixture:'second'}}];s.store.preferences.defaultAccountId='a';
  const j=await finish(s,'points_sync',{accountId:'b',from:'2026-11-01',to:'2026-11-26'});assert.equal(j.status,'done',j.message);assert.equal(selected.fixture,'second');assert.equal(s.points({accountId:'b',from:'2026-11-01',to:'2026-11-26'}).income,30);assert.equal(s.points({accountId:'a'}).complete,false);assert.equal('rows' in s.snapshot().points.b,false);
});
