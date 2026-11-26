import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Service} from '../lib/service.mjs';
import {validatePreferences} from '../lib/store.mjs';
async function finish(s,action,args){const q=await s.call(action,args);for(let i=0;i<500;i++){const j=s.store.state.jobs.find(j=>j.id===q.id);if(!['queued','running'].includes(j.status)){await s.store.chain;return j;}await new Promise(r=>setTimeout(r,5));}throw new Error('queue timeout');}
async function fixture(t,{sources=[],account=false,autoPublish=false,point=10}={}){
  const dir=await mkdtemp(join(tmpdir(),'magpie-acquire-'));const calls=[],published=[];
  const source={close(){},async resolveIdentity(keyword){return {doi:'10.1234/example',title:'Example paper'};},async candidates(name){calls.push(name);if(name==='unpaywall')throw new Error('未配置联系邮箱');return sources.includes(name)?[{source:name,url:'https://example.org/paper.pdf'}]:[];},async download(c,path){await writeFile(path,'fixture-pdf');return {path,bytes:11,name:'paper.pdf',source:c.source,identityCheck:{status:'matched'}};}};
  const session={close(){},cookies(){return{};},async identity(){return {uid:'u'};},async query(){return {doi:'10.1234/example',title:'Example paper'};},async quote(){return point;},async publish(task,mark){await mark();published.push(task.id);return {assistId:'A1'};}};
  const s=await new Service(dir,()=>session,undefined,()=>source).init({schedule:false});
  if(account){s.store.accounts.push({id:'a',uid:'u',enabled:true,status:'active',preferences:{}});s.store.preferences.defaultAccountId='a';}
  s.store.preferences.autoPublish=autoPublish;
  t.after(async()=>{s.close();await s.store.chain;await rm(dir,{recursive:true,force:true});});return {s,calls,published,source};
}
test('全文来源顺序、关闭、镜像和账户范围校验',async t=>{
  const {s}=await fixture(t,{account:true});
  await s.settings({patch:{fulltextSources:['scihub','openalex'],openalexApiKey:'private-key'}});
  await s.settings({accountId:'a',patch:{fulltextSources:['europepmc'],fulltextFallback:false}});
  assert.deepEqual(s.prefs(s.account('a')).fulltextSources,['europepmc']);
  assert.equal(s.snapshot().preferences.openalexApiKey,'');assert.equal(s.snapshot().openalexKeyConfigured,true);
  await assert.rejects(s.settings({accountId:'a',patch:{openalexApiKey:'x'}}),/全局/);
  assert.throws(()=>validatePreferences({fulltextSources:['scihub','scihub']}));assert.throws(()=>validatePreferences({scihubMirrors:['http://example.org']}));
});
test('无需账号按顺序取得全文，跳过未配置源并复用本地文件',async t=>{
  const {s,calls}=await fixture(t,{sources:['europepmc','scihub']});
  const j=await finish(s,'acquire',{keyword:'10.1234/example'});assert.equal(j.status,'done');assert.equal(j.result.status,'ready');
  assert.deepEqual(calls,['openalex','unpaywall','europepmc']);assert.equal(j.result.task.attempts[1].status,'unavailable');
  assert.equal(await readFile(j.result.file.path,'utf8'),'fixture-pdf');
  const again=await finish(s,'acquire',{keyword:'10.1234/example'});assert.equal(again.result.reused,true);assert.equal(calls.length,3);assert.equal(s.store.state.tasks.length,1);
});
test('无全文且无账号返回needs_account；关闭兜底不创建求助',async t=>{
  const {s}=await fixture(t);const j=await finish(s,'acquire',{keyword:'10.1234/example'});assert.equal(j.result.status,'needs_account');
  const retry=await finish(s,'acquire',{keyword:'10.1234/example',fallback:false});assert.equal(retry.result.status,'not_found');assert.equal(s.store.state.tasks.length,1);assert.ok(!s.store.state.jobs.some(j=>j.action==='publish'));
});
test('科研通兜底复用已有发布队列，默认关闭仅草稿并保留默认说明',async t=>{
  const {s,published}=await fixture(t,{account:true});s.store.preferences.note='需要最终版';
  const j=await finish(s,'acquire',{keyword:'10.1234/example'});assert.equal(j.status,'done');assert.equal(j.result.task.status,'draft');assert.equal(j.result.task.note,'需要最终版');assert.equal(published.length,0);
  assert.equal(s.store.state.tasks.length,1);assert.equal(j.result.task.attempts.at(-1).source,'ablesci');
});
test('开启自动发布则求助且重复获取不重复发布',async t=>{
  const {s,published}=await fixture(t,{account:true,autoPublish:true});
  await finish(s,'acquire',{keyword:'10.1234/example'});for(let i=0;i<200&&s.running;i++)await new Promise(r=>setTimeout(r,5));await s.store.chain;
  assert.equal(published.length,1);assert.equal(s.store.state.tasks[0].status,'waiting');
  await finish(s,'acquire',{keyword:'10.1234/example'});await s.store.chain;assert.equal(s.store.state.tasks.length,1);assert.equal(published.length,1);
});
test('超预算不自动发布，身份歧义不触发科研通',async t=>{
  const {s,published,source}=await fixture(t,{account:true,autoPublish:true,point:100});
  const j=await finish(s,'acquire',{keyword:'10.1234/example'});assert.equal(j.result.overBudget,true);assert.equal(published.length,0);
  source.resolveIdentity=async()=>{throw new Error('标题对应多个 DOI');};
  const ambiguous=await finish(s,'acquire',{keyword:'ambiguous title'});assert.equal(ambiguous.status,'failed');assert.equal(published.length,0);
});
test('MCP 工具描述与本地技能说明明确限定仅闭源文献调用',async()=>{
  const indexText=await readFile(new URL('../index.mjs',import.meta.url),'utf8');
  const skillText=await readFile(new URL('../skills/ablesci-local/SKILL.md',import.meta.url),'utf8');
  for(const text of [indexText,skillText]){
    assert.match(text,/闭源/);
    assert.match(text,/普通联网/);
  }
  assert.match(skillText,/不要调用本技能/);
  assert.match(indexText,/acquire_paper:\['仅在目标论文闭源/);
});
