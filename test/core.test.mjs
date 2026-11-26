import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from '../lib/service.mjs';
import { Session, parseIdentity, parseDetail, parsePoints, downloadPolicy, parseUrgentQuote, publicURL, BASE } from '../lib/protocol.mjs';
import { Store } from '../lib/store.mjs';
import { MockAgent } from 'undici/index.js';
import { startServer, localCall } from '../lib/server.mjs';

const detailHTML='<span class="assist-badge assist-badge-uploaded">待确认</span><div class="file-info"><span class="name">paper.pdf</span><span class="size">12 KB</span><span class="assistfile-badge">待采纳</span><input class="assist-file-id" value="F1"><a href="/assist/download?id=F1">下载</a></div><li class="layui-timeline-item" id="M1"><span class="timeline-user"><a class="user-name">Alice</a></span><div class="assist-log-message-content">已上传</div></li>';
const urgentHTML='<meta name="csrf-token" content="fixture"><form><p>悬赏积分：10。最低悬赏积分为 50 分，当前求助需要补充 40 分。最低要求是 12 分。每小时需 10 积分。</p><input name="bid_point" value="10" min="10"></form>';
function pdfBytes(){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const stream='BT /F1 12 Tf 72 720 Td (Verified paper DOI 10.1234/example. Local reading test.) Tj ET';objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);let body='%PDF-1.4\n';const offsets=[0];objects.forEach((o,i)=>{offsets.push(Buffer.byteLength(body));body+=`${i+1} 0 obj\n${o}\nendobj\n`;});const xref=Buffer.byteLength(body);body+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;return Buffer.from(body);
}
class FakeSession {
  constructor(){this.uid='u1';this.points=10;this.published=0;this.messagesSent=0;this.urgentSent=0;this.accepted=0;this.detailValue={status:'waiting',files:[],messages:[]};}
  close(){} cookies(){return {fixture:'cookie-secret'};} async identity(expected){assert.ok(!expected||expected===this.uid);return {uid:this.uid};}
  async profile(){return {points:600,name:'Fixture'};}
  async query(){return {title:'A verified paper',doi:'10.1234/example',url:'https://doi.org/10.1234/example',type:'1'};}
  async quote(){return this.points;}
  async publish(t,mark){await mark();this.published++;if(this.publishError)throw new Error('upstream timeout');return {assistId:'A1'};}
  async detail(){return structuredClone(this.detailValue);}
  async sync(){return [{assistId:'A1',title:'A verified paper'}];}
  async message(a,c,r,mark){await mark();this.messagesSent++;if(this.messageError)throw new Error('upstream timeout');}
  async urgentQuote(){return parseUrgentQuote(urgentHTML);}
  async urgent(id,options,limit,mark){const quote=parseUrgentQuote(urgentHTML,options);if(quote.expectedCost>limit)throw new Error('超过上限');await mark(quote);this.urgentSent++;if(this.urgentError)throw new Error('upstream timeout');return {quote};}
  async downloadInfo(id,mode){this.downloadOptions={mode};return {url:'https://example.org/file',policy:{estimatedCost:0,highspeed:false,reason:'fixture'}};}
  async downloadResponse(){const b=pdfBytes();return new Response(b,{headers:{'content-type':'application/pdf','content-length':this.badLength?String(b.length+20):String(b.length)}});}
  async accept(id,f,n,mark){await mark();this.accepted++;}
}
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'magpie-ablesci-test-'));const fake=new FakeSession();const s=await new Service(dir,()=>fake).init({schedule:false});s.store.accounts.push({id:'a1',uid:'u1',enabled:true,preferences:{},cookies:{fixture:'cookie-secret'}});s.store.preferences.defaultAccountId='a1';await s.store.save();t.after(async()=>{s.close();await s.store.chain;await rm(dir,{recursive:true,force:true});});return {s,fake,dir};}
async function job(s,action,args={}){const queued=await s.enqueue(action,args);for(let i=0;i<300;i++){const current=s.store.state.jobs.find(j=>j.id===queued.id);if(!['queued','running'].includes(current.status)){await s.store.chain;return current;}await new Promise(r=>setTimeout(r,5));}throw new Error('job did not finish');}
async function draft(s){const result=await job(s,'query',{keyword:'10.1234/example'});assert.equal(result.status,'done');return result.result.task;}
function published(s,extra={}){const t={id:'t1',accountId:'a1',assistId:'A1',status:'waiting',files:[],messages:[],autoDownload:false,publishedAt:new Date(Date.now()-20*60000).toISOString(),...extra};s.store.state.tasks.push(t);return t;}

test('身份只取本人链接，两处身份必须一致',()=>{const home='<div class="fly-home fly-panel"><a href="/user/home?id=u1">本人</a></div><a href="/user/home?id=other">其他</a>';assert.equal(parseIdentity(home,'<a class="user-link" href="/user/home?id=u1">本人</a>').uid,'u1');assert.throws(()=>parseIdentity(home,'<a class="user-link" href="/user/home?id=u2">另一个人</a>'),/不一致/);});
test('详情解析状态、文件去重与留言',()=>{const d=parseDetail(detailHTML+'<style>.assist-badge-finished{}</style>');assert.equal(d.status,'uploaded');assert.equal(d.files.length,1);assert.equal(d.files[0].name,'paper.pdf');assert.equal(d.messages[0].id,'M1');});
test('高速下载包含500分边界，低于500按固定2分授权，普通模式不申请高速',()=>{assert.equal(downloadPolicy(499,'free_first').highspeed,false);for(const points of [500,501,1000]){const p=downloadPolicy(points,'free_first');assert.equal(p.highspeed,true);assert.equal(p.estimatedCost,0);}for(const points of [0,1,499,null]){const p=downloadPolicy(points,'paid_allowed');assert.equal(p.highspeed,true);assert.equal(p.estimatedCost,2);}assert.equal(downloadPolicy(null,'free_first').highspeed,false);assert.equal(downloadPolicy(600,'normal').highspeed,false);});
test('置顶报价包括补悬赏、竞价和时长；缺少实时费率时停止',()=>{assert.deepEqual(parseUrgentQuote(urgentHTML),{bidPoints:12,hours:2,extraPoints:40,hourlyPoints:10,expectedCost:72});assert.throws(()=>parseUrgentQuote(urgentHTML.replace('每小时需 10 积分。','')),/完整置顶费用/);});
test('只解析当前账号积分，规则文案不能当作免费资格',()=>{assert.equal(parsePoints('<span id="user-point-now">1,234</span>'),1234);assert.equal(parsePoints('<span id="user-point-now">0</span>'),0);for(const html of ['积分≥500免费高速','<span id="user-point-now">--</span>','<span id="user-point-now">500积分</span>'])assert.equal(parsePoints(html),null);});
test('下载令牌使用同一账号Cookie、实时积分和highspeed，文件主机只接收令牌',async()=>{
  const mock=new MockAgent();mock.disableNetConnect();const pool=mock.get(BASE);const client=new Session();client.dispatcher=mock;
  client.jar.setCookieSync('session=owning-account; Path=/; Secure',BASE);
  const cases=[{points:500,mode:'free_first',speed:'1'},{points:499,mode:'free_first',speed:'0'},{points:499,mode:'paid_allowed',speed:'1'},{points:600,mode:'normal',speed:'0'},{points:null,profile:501,mode:'free_first',speed:'1'},{points:null,profile:null,mode:'free_first',speed:'0'}];
  const headers={cookie:'session=owning-account'};
  try{
    for(const [index,item] of cases.entries()){
      const fileId=`F${index}`;const csrfValue=`csrf-${index}`;
      const page=`<meta name="csrf-token" content="${csrfValue}">${item.points===null?'':`<span id="user-point-now">${item.points}</span>`}<script>var file_server = 9;</script>`;
      pool.intercept({path:`/assist/download?id=${fileId}`,headers}).reply(200,page);
      if(item.points===null)pool.intercept({path:'/',headers}).reply(200,item.profile===null?'无积分字段':`<span id="user-point-now">${item.profile}</span>`);
      pool.intercept({path:'/file/request-download-token',method:'POST',headers:{...headers,referer:`${BASE}/assist/download?id=${fileId}`}}).reply(options=>{
        assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)),{_csrf:csrfValue,highspeed:item.speed,type:'assistFile',id:fileId,file_server:'9'});
        return {statusCode:200,data:JSON.stringify({code:0,data:{host:'https://93.184.216.34/file',token:`token-${index}`}})};
      });
      const result=await client.downloadInfo(fileId,item.mode);assert.equal(result.policy.highspeed,item.speed==='1');assert.equal(result.policy.balance,item.points??item.profile??null);
      mock.get('https://93.184.216.34').intercept({path:`/file?token=token-${index}`,headers:received=>!received.cookie}).reply(200,'fixture file',{headers:{'content-type':'application/pdf'}});
      assert.equal(await (await client.downloadResponse(result.url)).text(),'fixture file');
    }
    mock.assertNoPendingInterceptors();
  }finally{await mock.close();}
});
test('迁移旧加速上限，保留账号任务记录及原先未授权2分加速的偏好',async t=>{
  const {s,dir}=await fixture(t);s.close();await s.store.chain;
  await writeFile(join(dir,'preferences.json'),JSON.stringify({...s.store.preferences,speed:'paid_allowed',maxAccelerationPoints:2}));
  await writeFile(join(dir,'accounts.json'),JSON.stringify([{...s.store.accounts[0],preferences:{maxAccelerationPoints:1}}]));
  await writeFile(join(dir,'tasks.json'),JSON.stringify({tasks:[{id:'old',accountId:'a1',speed:'paid_allowed',maxAccelerationPoints:0,files:[{id:'F1',path:'C:/saved.pdf'}]}],jobs:[{id:'old-job',args:{taskId:'old',speed:'paid_allowed',maxAccelerationPoints:1}}]}));
  const store=await new Store(dir).init();assert.equal(store.preferences.speed,'paid_allowed');assert.equal(store.accounts[0].preferences.speed,'free_first');assert.equal(store.state.tasks[0].speed,'free_first');assert.equal(store.state.jobs[0].args.speed,'free_first');assert.equal(store.state.tasks[0].files[0].path,'C:/saved.pdf');
  await store.save();for(const file of ['preferences.json','accounts.json','tasks.json'])assert.ok(!(await readFile(join(dir,file),'utf8')).includes('maxAccelerationPoints'));
});
test('微信 image/jpg 二维码兼容当前真实响应类型',async t=>{const {s,fake}=await fixture(t);fake.request=async()=>'<meta name="csrf-token" content="fixture">';fake.json=async()=>({code:0,data:{token:'fixture',url:'https://mp.weixin.qq.com/fixture'}});fake.downloadResponse=async()=>new Response(new Uint8Array([255,216,255,224]),{headers:{'content-type':'image/jpg'}});const r=await s.startLogin({method:'wechat'});assert.match(r.qrImage,/^data:image\/jpeg;base64,/);assert.equal(r.expiresIn,600);});
test('任务绑定创建账号，切换默认账号不影响原任务',async t=>{const {s,fake}=await fixture(t);const task=published(s);s.store.accounts.push({id:'a2',uid:'u2',enabled:true,preferences:{}});s.store.preferences.defaultAccountId='a2';const r=await job(s,'refresh',{taskId:task.id,accountId:'a2'});assert.equal(r.status,'done');assert.equal(r.args.accountId,'a1');assert.equal(fake.uid,'u1');});
test('拒绝内网文件目标',async()=>{for(const u of ['http://example.com/file','https://127.0.0.1/a','https://192.168.1.1/a','https://[::1]/a'])await assert.rejects(publicURL(u));});
test('账号偏好增量合并，错误默认账号不写入，公开状态不含 Cookie',async t=>{const {s}=await fixture(t);await s.settings({accountId:'a1',patch:{speed:'paid_allowed'}});await s.settings({accountId:'a1',patch:{maxPoints:30}});assert.deepEqual(s.store.accounts[0].preferences,{speed:'paid_allowed',maxPoints:30});await assert.rejects(s.settings({patch:{defaultAccountId:'missing'}}));assert.equal(s.store.preferences.defaultAccountId,'a1');assert.ok(!JSON.stringify(s.snapshot()).includes('cookie-secret'));});
test('超积分预算不自动发布，相同 DOI 复用任务',async t=>{const {s,fake}=await fixture(t);s.store.preferences.autoPublish=true;fake.points=100;const t1=await draft(s);const j=await job(s,'query',{keyword:'https://doi.org/10.1234/example'});assert.equal(j.result.task.id,t1.id);assert.equal(s.store.state.tasks.length,1);assert.equal(fake.published,0);const p=await job(s,'publish',{taskId:t1.id});assert.equal(p.status,'failed');assert.match(p.message,/超过/);});
test('发布超时记录不确定，重试不会重复发布，重启保持',async t=>{const {s,fake,dir}=await fixture(t);const task=await draft(s);fake.publishError=true;assert.equal((await job(s,'publish',{taskId:task.id})).status,'unknown');assert.equal(task.status,'publish_unknown');await job(s,'publish',{taskId:task.id});assert.equal(fake.published,1);s.close();const restarted=await new Service(dir,()=>fake).init({schedule:false});assert.equal(restarted.task(task.id).status,'publish_unknown');restarted.close();});
test('恢复中断的已发送任务为待核实，不重新发起',async t=>{const {s,dir,fake}=await fixture(t);published(s,{status:'publishing',urgentStatus:'submitting'});s.store.state.jobs=[{id:'j1',action:'publish',status:'running',sent:true,args:{accountId:'a1',taskId:'t1'}}];await s.store.save();s.close();const restored=await new Service(dir,()=>fake).init({schedule:false});assert.equal(restored.store.state.jobs[0].status,'unknown');assert.equal(restored.task('t1').urgentStatus,'unknown');assert.equal(fake.published,0);restored.close();});
test('刷新保留本地文件路径、核对结果与下载错误',async t=>{const {s,fake}=await fixture(t);const task=published(s,{files:[{id:'F1',name:'old.pdf',path:'C:/fixture.pdf',sha256:'hash',verified:true,downloadError:'old failure'}]});fake.detailValue=parseDetail(detailHTML);await job(s,'refresh',{taskId:task.id});assert.equal(task.files[0].path,'C:/fixture.pdf');assert.equal(task.files[0].verified,true);assert.equal(task.files[0].name,'paper.pdf');});
test('下载完整 PDF、读取真实文本，缓存复用且单次策略不改默认',async t=>{const {s,fake}=await fixture(t);fake.detailValue=parseDetail(detailHTML);const task=published(s,{files:fake.detailValue.files});s.store.accounts.push({id:'a2',uid:'u2',enabled:true,preferences:{}});s.store.preferences.defaultAccountId='a2';let selectedCookies;s.sessionFactory=cookies=>{selectedCookies=cookies;return fake;};const j=await job(s,'download',{taskId:task.id,fileId:'F1',accountId:'a2',speed:'paid_allowed'});assert.equal(j.status,'done',j.message);assert.deepEqual(selectedCookies,{fixture:'cookie-secret'});assert.equal(j.args.accountId,'a1');assert.equal(fake.downloadOptions.mode,'paid_allowed');assert.equal(s.store.preferences.speed,'free_first');assert.equal(task.files[0].sha256.length,64);const read=await s.read({taskId:task.id,fileId:'F1'});assert.equal(read.totalPages,1);assert.match(read.pages[0].text,/10.1234\/example/);const cached=await job(s,'download',{taskId:task.id,fileId:'F1'});assert.equal(cached.result.cached,true);});
test('下载长度不符不标记完成、不自动采纳',async t=>{const {s,fake}=await fixture(t);fake.badLength=true;fake.detailValue=parseDetail(detailHTML);const task=published(s,{files:fake.detailValue.files,acceptance:'after_download'});const j=await job(s,'download',{taskId:task.id,fileId:'F1'});assert.equal(j.status,'failed');assert.equal(task.files[0].path,undefined);assert.equal(fake.accepted,0);});
test('留言超时禁止相同内容自动重发',async t=>{const {s,fake}=await fixture(t);const task=published(s);fake.messageError=true;const args={taskId:task.id,content:'需要补充材料',confirm:true};assert.equal((await job(s,'message',args)).status,'unknown');assert.equal((await job(s,'message',args)).status,'failed');assert.equal(fake.messagesSent,1);});
test('自动置顶只在等待超时且无文件时执行一次',async t=>{const {s,fake}=await fixture(t);const task=published(s,{autoUrgent:true,urgentAfterMinutes:5,maxUrgentPoints:100});await job(s,'refresh',{taskId:task.id});for(let i=0;i<100&&s.running;i++)await new Promise(r=>setTimeout(r,5));assert.equal(fake.urgentSent,1);assert.equal(task.urgentStatus,'done');await job(s,'refresh',{taskId:task.id});assert.equal(fake.urgentSent,1);});
test('置顶超预算不提交，有文件时不提交，未知结果不重试',async t=>{const {s,fake}=await fixture(t);const task=published(s,{maxUrgentPoints:30});assert.equal((await job(s,'urgent',{taskId:task.id,confirm:true})).status,'failed');assert.equal(fake.urgentSent,0);task.maxUrgentPoints=100;fake.detailValue=parseDetail(detailHTML);await job(s,'urgent',{taskId:task.id,confirm:true});assert.equal(fake.urgentSent,0);fake.detailValue={status:'waiting',files:[],messages:[]};fake.urgentError=true;assert.equal((await job(s,'urgent',{taskId:task.id,confirm:true})).status,'unknown');await job(s,'urgent',{taskId:task.id,confirm:true});assert.equal(fake.urgentSent,1);});
test('登录使用新版图片验证凭据及确认接口，不保存密码',async t=>{const {s,fake}=await fixture(t);const calls=[];fake.json=async(path,opts)=>{calls.push({path,form:opts?.form});if(path.includes('verify-password'))return {code:0,data:{captcha_proof:'proof'}};if(path==='/site/login')return {code:0,data:{confirm_token:'confirm',confirm_csrf:'fresh'}};if(path==='/site/confirm-login')return {code:0,data:{confirmed:true}};throw new Error(path);};s.sessions.set('login',{client:fake,method:'password',c:{name:'_csrf',value:'fixture'},captchaId:'image',expires:Date.now()+60000});const r=await s.passwordLogin({sessionId:'login',email:'fixture@example.com',password:'  test password  ',captcha:'abcde'});assert.equal(r.status,'done');assert.equal(calls[1].form.captcha_proof,'proof');assert.equal(calls[1].form.password,'  test password  ');assert.equal(calls[2].path,'/site/confirm-login');assert.ok(!JSON.stringify(s.store.accounts).includes('test password'));});
test('本地 API 验证令牌、来源和端口复用；null origin 无法读取令牌 HTML',async t=>{const dir=await mkdtemp(join(tmpdir(),'magpie-ablesci-http-'));const server=await startServer({port:0,directory:dir,schedule:false});t.after(async()=>{await server.close();await rm(dir,{recursive:true,force:true});});const base=`http://127.0.0.1:${server.port}`;assert.equal((await fetch(base+'/api/state')).status,401);assert.equal((await fetch(base,{headers:{origin:'https://example.org'}})).status,403);const root=await fetch(base,{headers:{origin:'null'}});assert.equal(root.headers.get('access-control-allow-origin'),null);const state=await localCall(server.port,'state');assert.equal(state.preferences.speed,'free_first');const again=await startServer({port:server.port,directory:dir});assert.equal(again.reused,true);assert.equal((await fetch(base+'/app.js')).status,200);});
test('服务重启保留页面令牌，不同数据目录隔离且无效令牌仍被拒绝',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'magpie-ablesci-token-'));
  let server,other;
  t.after(async()=>{await server?.close();await other?.close();await rm(dir,{recursive:true,force:true});});
  server=await startServer({port:0,directory:join(dir,'main'),schedule:false});
  const port=server.port,base=`http://127.0.0.1:${port}`,token=server.token;
  assert.equal((await readFile(join(dir,'main','.local-token'),'utf8')).trim(),token);
  await server.close();server=undefined;
  server=await startServer({port,directory:join(dir,'main'),schedule:false});
  assert.equal(server.token,token);
  const headers={'x-ablesci-token':token,origin:'null'};
  assert.equal((await fetch(base+'/api/state',{headers})).status,200);
  const saved=await fetch(base+'/api/call',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({action:'settings',args:{patch:{note:'restart retained'}}})});
  assert.equal(saved.status,200);assert.equal(server.service.store.preferences.note,'restart retained');
  assert.equal((await fetch(base+'/api/state',{headers:{'x-ablesci-token':'invalid'}})).status,401);
  assert.equal((await fetch(base+'/.local-token')).status,401);
  assert.equal((await fetch(base,{headers:{origin:'null'}})).headers.get('access-control-allow-origin'),null);
  assert.ok(!JSON.stringify(server.service.snapshot()).includes(token));
  other=await startServer({port:0,directory:join(dir,'other'),schedule:false});assert.notEqual(other.token,token);
});
test('宿主切换期间旧端口刚释放可自动接管，非本服务占用仍报错',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'magpie-handoff-'));
  let holder,next,foreign;
  t.after(async()=>{await next?.close();await new Promise(ok=>holder?holder.close(ok):ok());await new Promise(ok=>foreign?foreign.close(ok):ok());await rm(dir,{recursive:true,force:true});});
  holder=createServer((_,res)=>res.destroy());
  await new Promise(ok=>holder.listen(0,'127.0.0.1',ok));
  const port=holder.address().port;
  setTimeout(()=>{holder.close();holder=undefined;},120);
  next=await startServer({port,directory:join(dir,'main'),schedule:false});
  assert.equal(next.port,port);assert.ok(!next.reused);
  await next.close();next=undefined;
  foreign=createServer((_,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({name:'other-service',version:'1.0.0'}));});
  await new Promise(ok=>foreign.listen(0,'127.0.0.1',ok));
  await assert.rejects(startServer({port:foreign.address().port,directory:join(dir,'other'),schedule:false}),/被其他服务占用/);
});
