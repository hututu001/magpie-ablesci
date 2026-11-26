import { randomUUID, createHash } from 'node:crypto';
import { mkdir, rename, readFile, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { join, resolve, extname } from 'node:path';
import { Store, validatePreferences, GLOBAL_PREFERENCES } from './store.mjs';
import { BASE, Session, csrf, success, plain } from './protocol.mjs';
import { pointRange, pointStatistics, syncPoints } from './points.mjs';
import { Supplements, searchOptions, normalizeDOI } from './supplements.mjs';
import { FullText } from './fulltext.mjs';

const now = () => new Date().toISOString();
const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const text = (v, max = 4000) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error('请填写有效内容'); return v.trim(); };
const safeName = n => String(n || 'paper.bin').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 160) || 'paper.bin';
const cleanJob = ({ args, ...job }) => job;

export class Service {
  constructor(directory, sessionFactory = (cookies, proxy) => new Session(cookies, proxy), supplementFactory = proxy => new Supplements(proxy), fulltextFactory = proxy => new FullText(proxy)) { this.store = new Store(directory); this.sessions = new Map(); this.sessionFactory = sessionFactory; this.supplementFactory=supplementFactory; this.fulltextFactory=fulltextFactory; this.running = false; this.stopped = false; }
  async init({ schedule = true } = {}) {
    await this.store.init();
    for (const j of this.store.state.jobs) if (j.status === 'running') { j.status = j.sent ? 'unknown' : 'failed'; j.message = j.sent ? '程序中断，操作结果待核实；不会自动重复提交' : '程序中断，可重新执行'; }
    for (const t of this.store.state.tasks) { if (t.status === 'publishing') t.status = 'publish_unknown'; if(t.urgentStatus==='submitting')t.urgentStatus='unknown';if (t.downloading) { t.downloading = false; for(const f of t.files)if(!f.path)f.downloadError='上次下载中断，请手动重试'; } }
    for(const item of this.store.state.supplements){if(['resolving','searching'].includes(item.status)){item.status='failed';item.message='上次查找中断，请重新查找';}item.downloading=false;}
    for(const t of this.store.state.tasks)if(t.status==='acquiring'){t.status='not_found';t.acquisitionMessage='上次获取中断，可重新尝试';}
    await this.store.save();
    if (schedule) { this.timer = setInterval(() => { void this.tick().catch(e => { this.lastError = e.message; }); }, 15000); this.timer.unref?.(); }
    void this.runQueue(); return this;
  }
  close() { this.stopped = true; clearInterval(this.timer); for (const s of this.sessions.values()) s.client.close(); }
  snapshot() { return { accounts: this.store.publicAccounts(), preferences: {...this.store.preferences,openalexApiKey:''}, openalexKeyConfigured:!!this.store.preferences.openalexApiKey, tasks: this.store.state.tasks, supplements:this.store.state.supplements, points:Object.fromEntries(Object.entries(this.store.state.points).map(([id,{rows,...info}])=>[id,{...info,count:rows.length}])), jobs: this.store.state.jobs.map(cleanJob), dataDirectory: this.store.directory, lastError: this.lastError || '' }; }
  account(id) { const a = this.store.accounts.find(a => a.id === (id || this.store.preferences.defaultAccountId)); if (!a) throw new Error('请添加账号并选择默认账号'); if (!a.enabled) throw new Error('账号已停用'); return a; }
  task(id) { const t = this.store.state.tasks.find(t => t.id === id); if (!t) throw new Error('求助任务不存在'); return t; }
  supplement(id) { const item=this.store.state.supplements.find(s=>s.id===id);if(!item)throw new Error('补充材料记录不存在');return item; }
  points({accountId,from,to,page=1}={}) { const account=this.account(accountId);return {accountId:account.id,...pointStatistics(this.store.state.points[account.id],{from,to},page)}; }
  prefs(account, overrides = {}) { return validatePreferences(overrides, { ...this.store.preferences, ...(account.preferences || {}) }); }
  async withAccount(id, fn) {
    const a = this.account(id); const client = this.sessionFactory(a.cookies, this.store.preferences.proxy);
    try { await client.identity(a.uid); a.status = 'active'; const result = await fn(client, a); a.cookies = client.cookies(); a.updatedAt = now(); await this.store.save(); return result; }
    catch (e) { a.lastError = e.message; if (e.code === 'LOGIN_EXPIRED') a.status = 'expired'; await this.store.save(); throw e; }
    finally { client.close(); }
  }
  async bind(client, label, expectedId) {
    const who = await client.identity(); let a = this.store.accounts.find(a => a.uid === who.uid);
    if (expectedId && a?.id !== expectedId) throw new Error('请使用原账号更新登录');
    if (!a) { a = { id: randomUUID(), uid: who.uid, label: label || who.email || `科研通 ${who.uid}`, enabled: true, autoSign: false, preferences: {}, createdAt: now() }; this.store.accounts.push(a); }
    Object.assign(a, who, { cookies: client.cookies(), status: 'active', updatedAt: now(), lastError: '' });
    try { Object.assign(a, await client.profile()); } catch { /* identity is already verified; profile can be refreshed later */ }
    if (!this.store.preferences.defaultAccountId) this.store.preferences.defaultAccountId = a.id;
    await this.store.save(); return { account: this.store.publicAccounts().find(x => x.id === a.id), message: '账号登录已保存' };
  }
  loginSession(id) { const s = this.sessions.get(id); if (!s || Date.now() > s.expires) { if (s) s.client.close(); this.sessions.delete(id); throw new Error('登录会话已过期，请重新开始'); } return s; }
  async startLogin({ method = 'wechat', label = '', accountId = '' } = {}) {
    if (!['wechat','password'].includes(method)) throw new Error('登录方式无效');
    for (const [id,s] of this.sessions) if (Date.now() > s.expires) { s.client.close(); this.sessions.delete(id); }
    const client = this.sessionFactory(null, this.store.preferences.proxy); const c = csrf(await client.request('/site/login', { auth: false }));
    const id = randomUUID(); const s = { client, c, method, label: String(label).slice(0,80), accountId, expires: Date.now() + 600000 }; this.sessions.set(id,s);
    if (method === 'password') return { sessionId: id, expiresIn: 600 };
    const payload = success(await client.json('/site/wx-login-qrcode', { auth: false, referer: BASE + '/site/login' }));
    const qr = payload.data || {}; if (!qr.token || !qr.url) throw new Error('未返回二维码'); s.token = qr.token;
    if (/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(qr.url) && qr.url.length < 300000) return { sessionId:id, expiresIn:600, qrImage:qr.url };
    // The image is read locally and returned as data, never a remote executable page.
    const u = new URL(qr.url, BASE); if (u.protocol !== 'https:' || !/(^|\.)(ablesci\.com|weixin\.qq\.com)$/.test(u.hostname)) throw new Error('二维码地址无效');
    const response = await client.downloadResponse(u.href); const bytes = Buffer.from(await response.arrayBuffer());
    const mime=(response.headers.get('content-type')||'').split(';')[0].toLowerCase();
    if (bytes.length > 500000 || !/^image\/(png|jpe?g)$/.test(mime)) throw new Error('二维码不是有效图片');
    return { sessionId: id, expiresIn: 600, qrImage: `data:${mime==='image/jpg'?'image/jpeg':mime};base64,${bytes.toString('base64')}` };
  }
  async pollLogin({ sessionId }) {
    const s = this.loginSession(sessionId); if (s.busy) return { status: 'pending' }; s.busy = true;
    try {
      if (!s.confirmed) { const p = await s.client.json(`/site/wx-login-status?r=${Date.now()}&token=${encodeURIComponent(s.token)}`, { auth: false, referer: BASE + '/site/login' }); if (Number(p.code) !== 0) return { status: 'pending', message: plain(p.msg || '等待扫码') }; s.confirmed = true; }
      const result = await this.bind(s.client,s.label,s.accountId); s.client.close(); this.sessions.delete(sessionId); return { status: 'done', ...result };
    } finally { s.busy = false; }
  }
  async passwordLogin({ sessionId, email, password, captcha = '' }) {
    const s = this.loginSession(sessionId); if (s.method !== 'password') throw new Error('登录会话类型不符');
    let proof='';
    if(captcha&&s.captchaId){const checked=success(await s.client.json('/site/verify-password-login-captcha',{auth:false,form:{[s.c.name]:s.c.value,email:text(email,254),verify_only:1,captcha_id:s.captchaId,captcha_code:text(captcha,32)},referer:BASE+'/site/login'}));proof=checked.data?.captcha_proof;if(!proof)throw new Error('图片验证未返回凭据');}
    if(typeof password!=='string'||!password||password.length>128)throw new Error('请填写有效密码');
    const p = await s.client.json('/site/login', { auth: false, form: { [s.c.name]: s.c.value, email: text(email,254), password, remember: '1', ...(proof ? { captcha_proof:proof } : {}) }, referer: BASE + '/site/login' });
    if(p.data?.csrf)s.c.value=typeof p.data.csrf==='object'?p.data.csrf.token:p.data.csrf;
    if (Number(p.code) !== 0) { return { status: 'pending', needsCaptcha: String(p.data?.verify) === '1'||!!p.data?.captcha_required||['CAPTCHA_REQUIRED','CAPTCHA_INVALID'].includes(p.data?.error_code), message: plain(p.msg || '登录失败') }; }
    if (p.data?.confirm_token) { const q = success(await s.client.json('/site/confirm-login', { auth: false, form: { [s.c.name]: p.data.confirm_csrf, confirm_token: p.data.confirm_token }, referer: BASE + '/site/login' })); if (!q.data?.confirmed) throw new Error('科研通未确认登录'); }
    const result = await this.bind(s.client,s.label,s.accountId); s.client.close(); this.sessions.delete(sessionId); return { status: 'done', ...result };
  }
  async captcha({ sessionId }) {
    const s = this.loginSession(sessionId);
    if(s.method!=='password')throw new Error('此登录方式无需图片验证');
    const result=success(await s.client.json('/site/create-password-login-captcha',{auth:false,form:{[s.c.name]:s.c.value},referer:BASE+'/site/login'}));
    const d=result.data||{};if(!d.captcha_id||!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(d.image||'')||d.image.length>500000)throw new Error('验证码响应无效');
    s.captchaId=d.captcha_id;return {image:d.image};
  }
  async settings(input) {
    if (input.accountId) { const a = this.account(input.accountId); const patch=input.patch||{}; if(GLOBAL_PREFERENCES.some(k=>k in patch))throw new Error('此项只支持全局设置'); const merged = validatePreferences(patch, this.prefs(a)); a.preferences = input.reset ? {} : {...a.preferences,...Object.fromEntries(Object.keys(patch).filter(k=>k in merged).map(k => [k,merged[k]]))}; }
    else { const next=validatePreferences(input.patch || {},this.store.preferences); if (next.defaultAccountId && !this.store.accounts.some(a=>a.id===next.defaultAccountId&&a.enabled)) throw new Error('默认账号不存在或已停用'); this.store.preferences=next; }
    await this.store.save(); return this.snapshot();
  }
  async updateAccount({ accountId, label, enabled, autoSign, remove = false }) {
    const a = this.store.accounts.find(x => x.id === accountId); if (!a) throw new Error('账号不存在');
    if (remove) { if (this.store.state.tasks.some(t => t.accountId === accountId)) throw new Error('此账号有关联任务，请停用保留记录'); this.store.accounts = this.store.accounts.filter(x=>x.id!==accountId); if (this.store.preferences.defaultAccountId === accountId) this.store.preferences.defaultAccountId = ''; }
    else { if (label !== undefined) a.label = text(label,80); for (const [k,v] of Object.entries({ enabled, autoSign })) if (v !== undefined) { if (typeof v !== 'boolean') throw new Error('账号开关格式错误'); a[k] = v; } }
    await this.store.save(); return { accounts: this.store.publicAccounts() };
  }
  async enqueue(action, args = {}) {
    const allowed = ['acquire','query','publish','refresh','sync','download','accept','message','sign','profile','urgent_quote','urgent','points_sync','supplement_search','supplement_download'];
    if (!allowed.includes(action)) throw new Error('不支持的操作');
    const task = args.taskId ? this.task(args.taskId) : null;
    if(action==='acquire'){
      const accountId=args.accountId||this.store.preferences.defaultAccountId||'';if(accountId)this.account(accountId);
      args={keyword:text(args.keyword,2000),accountId,...(args.note!==undefined?{note:String(args.note).slice(0,4000)}:{}),...(args.remark!==undefined?{remark:String(args.remark).slice(0,2000)}:{}),...(args.sources!==undefined?{sources:validatePreferences({fulltextSources:args.sources}).fulltextSources}:{}),...(args.fallback!==undefined?{fallback:validatePreferences({fulltextFallback:args.fallback}).fulltextFallback}:{})};
    }
    else if(action==='supplement_search')args=searchOptions(args);
    else if(action==='supplement_download'){const item=this.supplement(args.searchId);const ids=args.fileIds??item.files.filter(f=>f.status==='found').map(f=>f.id);if(!Array.isArray(ids)||!ids.length||ids.some(id=>!item.files.some(f=>f.id===id&&f.status==='found')))throw new Error('请选择已确认存在的补充材料');args={searchId:item.id,fileIds:[...new Set(ids)].sort()};}
    else {const a=this.account(task?.accountId || args.accountId);args={...args,accountId:a.id};delete args._acquireTaskId;if(action==='points_sync')Object.assign(args,pointRange(args));}
    const duplicate = this.store.state.jobs.find(j => ['queued','running'].includes(j.status) && j.action === action && j.args.accountId === args.accountId && (j.args.taskId || '') === (args.taskId || '') && (j.args.fileId || '') === (args.fileId || '') && (j.args.searchId||'')===(args.searchId||'') && (!['acquire','query','supplement_search','supplement_download','points_sync'].includes(action)||JSON.stringify(j.args)===JSON.stringify(args)));
    if (duplicate) return cleanJob(duplicate);
    const j = { id: randomUUID(), action, args, status: 'queued', createdAt: now(), message: '等待执行' };
    this.store.state.jobs.unshift(j); this.store.state.jobs = this.store.state.jobs.filter((x,i)=>i<150 || ['queued','running'].includes(x.status)); await this.store.save(); void this.runQueue(); return cleanJob(j);
  }
  async runQueue() {
    if (this.running || this.stopped) return; this.running = true;
    try {
      for (;;) {
        const j = this.store.state.jobs.findLast(j=>j.status==='queued'); if (!j || this.stopped) break;
        j.status = 'running'; j.message = '正在执行'; await this.store.save();
        try { j.result = await this.execute(j); j.status = 'done'; j.message = '已完成'; }
        catch (e) { j.status = j.sent ? 'unknown' : 'failed'; j.message = e.message; }
        j.finishedAt = now(); await this.store.save();
      }
    } finally { this.running = false; }
  }
  async execute(j) {
    const x = j.args; const marked = async () => { j.sent = true; await this.store.save(); };
    if(j.action==='acquire')return this.acquire(j);
    if(j.action==='supplement_search'||j.action==='supplement_download')return this.executeSupplement(j);
    return this.withAccount(x.accountId, async (client,a) => {
      const p = this.prefs(a); const t = x.taskId ? this.task(x.taskId) : null;
      if (j.action === 'profile') { Object.assign(a,await client.profile()); return this.store.publicAccounts().find(x=>x.id===a.id); }
      if(j.action==='points_sync'){
        await syncPoints(client,x,async ledger=>{ledger.jobId=j.id;this.store.state.points[a.id]=ledger;j.message=`正在读取积分明细 ${ledger.page} / ${ledger.totalPages} 页`;if(ledger.currentPoints!==null&&ledger.currentPoints!==undefined)a.points=ledger.currentPoints;await this.store.save();},()=>this.stopped);
        return this.points({accountId:a.id,from:x.from,to:x.to});
      }
      if (j.action === 'sign') {
        const result = await client.json('/user/sign'); const msg = plain(result.msg || '');
        if (Number(result.code) !== 0 && !/已签到|您今天已于/.test(msg)) success(result);
        a.lastSignDate = day(); a.lastSignMessage = msg || '签到成功'; Object.assign(a,await client.profile()); return { message: a.lastSignMessage, points: a.points };
      }
      if (j.action === 'query') {
        const keyword = text(x.keyword,2000); const kind = x.kind || p.kind; if (!['article','supplement'].includes(kind)) throw new Error('文献类型无效');
        if(x.point!==undefined&&(!Number.isInteger(x.point)||x.point<1||x.point>p.maxPoints))throw new Error('悬赏积分必须是默认上限内的正整数');
        const norm = keyword.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i,'').trim().toLowerCase();
        const existing = this.store.state.tasks.find(t=>t.id!==x._acquireTaskId&&t.accountId===a.id && t.kind===kind && !['acquiring','not_found','needs_account','ready'].includes(t.status) && (t.keyword.toLowerCase()===norm || t.doi?.toLowerCase()===norm));
        if (existing) return { task: existing, reused: true };
        const info = await client.query(keyword); if (!info.title) throw new Error('未查到明确文献，请使用 DOI 或 PMID');
        const duplicate = info.doi && this.store.state.tasks.find(t=>t.id!==x._acquireTaskId&&t.accountId===a.id && t.kind===kind && !['acquiring','not_found','needs_account','ready'].includes(t.status)&&t.doi?.toLowerCase()===info.doi.toLowerCase()); if (duplicate) return { task: duplicate, reused: true };
        const seed=x._acquireTaskId?this.task(x._acquireTaskId):null;
        const task = { ...seed,id: seed?.id||randomUUID(), accountId: a.id, keyword: norm, ...info, kind, note: String(x.note ?? p.note).slice(0,4000), remark: String(x.remark ?? p.remark).slice(0,2000), point: Number(x.point) || 0, status: 'draft', files: [], messages: [], createdAt: seed?.createdAt||now(), autoDownload: p.autoDownload, acceptance: p.acceptance, speed: p.speed };
        for(const k of ['autoUrgent','urgentAfterMinutes','urgentHours','urgentBidPoints','maxUrgentPoints'])task[k]=p[k];
        task.point = await client.quote(task); task.quotedAt = now(); if(seed)this.store.state.tasks[this.store.state.tasks.indexOf(seed)]=task;else this.store.state.tasks.unshift(task); await this.store.save();
        if (p.autoPublish && task.point <= p.maxPoints) await this.enqueue('publish',{ taskId: task.id });
        return { task, requiresPublish: !p.autoPublish||task.point>p.maxPoints, overBudget: task.point > p.maxPoints };
      }
      if (j.action === 'publish') {
        if (t.assistId) return { task:t, reused:true };
        if (['publishing','publish_unknown'].includes(t.status)) throw new Error('发布结果不确定，请同步求助记录核实，不能重复提交');
        for (const key of ['title','note','remark']) if (x[key] !== undefined) t[key] = key==='title'?text(x[key],2000):String(x[key]).slice(0,4000);
        t.point = await client.quote(t); t.quotedAt = now();
        if (t.point > p.maxPoints) throw new Error(`求助需 ${t.point} 积分，超过默认上限 ${p.maxPoints}`);
        try {
          const result = await client.publish(t,async()=>{ t.status='publishing'; await marked(); });
          Object.assign(t,result,{ status:'waiting',publishedAt:now(),monitor:true,nextCheckAt:Date.now()+60000,monitorUntil:Date.now()+p.monitorHours*3600000 });
        } catch(e) { t.status=j.sent?'publish_unknown':'draft'; throw e; }
        return { task:t };
      }
      if (j.action === 'sync') {
        const items = await client.sync(); for (const item of items) if (!this.store.state.tasks.some(t=>t.accountId===a.id&&t.assistId===item.assistId)) this.store.state.tasks.unshift({id:randomUUID(),accountId:a.id,keyword:item.title,...item,status:'unknown',kind:'article',files:[],messages:[],createdAt:now(),monitor:false});
        return { count:items.length, message:'已同步；不确定的发布可在任务详情关联科研通编号' };
      }
      if (!t?.assistId) throw new Error('求助尚未发布');
      if (j.action === 'refresh') {
        const detail=await client.detail(t.assistId); detail.files=detail.files.map(f=>({...t.files.find(old=>old.id===f.id),...f}));
        for(const f of detail.files)if(/已(?:被)?采纳/.test(f.status))f.acceptPending=false;
        Object.assign(t,detail,{lastCheckedAt:now(),nextCheckAt:Date.now()+p.pollSeconds*1000});
        if (['closed','rejected','finished','accepted'].includes(t.status)) t.monitor=false;
        if (t.autoDownload) for(const f of t.files) if (!f.path && !f.downloadError) await this.enqueue('download',{taskId:t.id,fileId:f.id});
        if(t.autoUrgent&&t.status==='waiting'&&!t.files.length&&!t.urgentAttemptedAt&&t.publishedAt&&Date.now()-Date.parse(t.publishedAt)>=(t.urgentAfterMinutes??p.urgentAfterMinutes)*60000){t.urgentAttemptedAt=now();await this.store.save();await this.enqueue('urgent',{taskId:t.id,automatic:true});}
        return { task:t };
      }
      if(j.action==='urgent_quote'||j.action==='urgent'){
        const options={urgentHours:t.urgentHours??p.urgentHours,urgentBidPoints:t.urgentBidPoints??p.urgentBidPoints};
        if(j.action==='urgent_quote'){t.urgentQuote=await client.urgentQuote(t.assistId,options);return {quote:t.urgentQuote,limit:Math.min(t.maxUrgentPoints??p.maxUrgentPoints,p.maxUrgentPoints)};}
        if(['done','unknown','submitting'].includes(t.urgentStatus))throw new Error('此任务已经置顶或结果待核实，不重复提交');
        if(x.automatic&&!t.autoUrgent)throw new Error('已关闭自动置顶');
        if(!x.automatic&&!x.confirm)throw new Error('立即置顶需明确确认，或启用超时自动置顶');
        const fresh=await client.detail(t.assistId);if(fresh.status!=='waiting'||fresh.files.length)throw new Error('求助已有文件或已结束，跳过紧急置顶');
        t.urgentAttemptedAt=now();await this.store.save();
        try{const result=await client.urgent(t.assistId,options,Math.min(t.maxUrgentPoints??p.maxUrgentPoints,p.maxUrgentPoints),async quote=>{t.urgentQuote=quote;t.urgentStatus='submitting';await marked();});t.urgentStatus='done';return result;}catch(e){t.urgentStatus=j.sent?'unknown':'failed';throw e;}
      }
      if (j.action === 'message') {
        if (!p.allowMessages && !x.confirm) throw new Error('自动留言未开启；请确认发送或修改默认设置');
        const content=text(x.content,2000);
        if (this.store.state.jobs.some(old=>old.id!==j.id&&old.action==='message'&&['done','unknown'].includes(old.status)&&old.args.taskId===t.id&&old.args.content===content&&old.args.replyId===x.replyId)) throw new Error('此留言已发送或结果未确认，请先刷新查看');
        await client.message(t.assistId,content,x.replyId,marked); return {message:'留言已发送'};
      }
      if (j.action === 'accept') {
        const f = t.files.find(f=>f.id===x.fileId); if (!f) throw new Error('文件不属于当前任务');
        const acceptance=t.acceptance||p.acceptance;
        if (!x.confirm && !(acceptance==='after_download'&&f.path) && !(acceptance==='after_verified'&&f.path&&f.verified)) throw new Error('需要确认采纳，或按默认规则先下载／核对文件');
        if (f.acceptPending) throw new Error('采纳结果待核实，请先刷新');
        await client.accept(t.assistId,f.id,String(x.note||''),async()=>{ f.acceptPending=true; await marked(); });
        f.acceptPending=false; f.status='已采纳'; return {message:'已采纳'};
      }
      if (j.action === 'download') return this.download(client,t,x.fileId,p, x);
    });
  }
  async acquire(j) {
    const x=j.args;const account=this.store.accounts.find(a=>a.id===x.accountId);const p=account?this.prefs(account):this.store.preferences;
    const norm=x.keyword.trim().toLowerCase();const doi=normalizeDOI(norm);
    const matches=t=>t.kind==='article'&&(t.keyword===norm||(doi&&t.doi?.toLowerCase()===doi));
    const cached=async t=>{for(const f of t.files||[])if(f.path){try{if((await stat(f.path)).size===f.bytes)return f;}catch{}}};
    for(const t of this.store.state.tasks.filter(matches)){const file=await cached(t);if(file)return {task:t,file,status:'ready',reused:true,read:{taskId:t.id,fileId:file.id}};}
    let item=this.store.state.tasks.find(t=>matches(t)&&t.acquisition&&!t.assistId&&['not_found','needs_account'].includes(t.status));
    const client=this.fulltextFactory(this.store.preferences.proxy);
    try{
      j.message='正在确认文献标题与 DOI';await this.store.save();
      const identity=await client.resolveIdentity(x.keyword);
      for(const t of this.store.state.tasks.filter(t=>t.kind==='article'&&t.doi&&t.doi.toLowerCase()===identity.doi?.toLowerCase())){const file=await cached(t);if(file)return {task:t,file,status:'ready',reused:true,read:{taskId:t.id,fileId:file.id}};}
      if(!item){item={id:randomUUID(),keyword:norm,kind:'article',accountId:account?.id||'',files:[],messages:[],createdAt:now()};this.store.state.tasks.unshift(item);}
      Object.assign(item,identity,{title:identity.title||identity.doi||x.keyword,status:'acquiring',acquisition:true,attempts:[],acquisitionMessage:'正在查找全文'});
      const progress=async message=>{j.message=message;item.acquisitionMessage=message;await this.store.save();};
      for(const source of x.sources??p.fulltextSources){
        if(this.stopped)throw new Error('获取已中断，可重新尝试');
        const attempt={source,status:'searching',message:'查找中'};item.attempts.push(attempt);await progress(`正在尝试 ${source}`);
        try{
          const candidates=await client.candidates(source,identity,p);attempt.candidates=candidates.length;const errors=[];
          for(const candidate of candidates.slice(0,8)){
            if(this.stopped)throw new Error('获取已中断，可重新尝试');
            await progress(`正在从 ${source} 下载全文`);
            try{
              const dir=resolve(p.downloadDirectory||join(this.store.directory,'downloads'),item.id);await mkdir(dir,{recursive:true});
              const file={id:'fulltext',...await client.download(candidate,join(dir,'fulltext.pdf'),identity)};
              item.files=[file];item.status='ready';item.source=source;attempt.status='downloaded';attempt.message='全文已保存';
              await progress('全文已保存到本机，可以直接阅读');
              return {task:item,file,status:'ready',read:{taskId:item.id,fileId:file.id},identityCheck:file.identityCheck};
            }catch(e){errors.push(e.message);}
          }
          attempt.status=errors.length?'unavailable':'not_found';attempt.message=errors.length?errors.join('；').slice(0,600):'未找到可下载全文';
        }catch(e){attempt.status='unavailable';attempt.message=e.message;}
        await this.store.save();
      }
      if(!(x.fallback??p.fulltextFallback)){item.status='not_found';await progress('已尝试所选来源，未取得全文');return {task:item,status:'not_found'};}
      if(!account){item.status='needs_account';await progress('未取得全文，请添加科研通账号后继续求助');return {task:item,status:'needs_account'};}
      const attempt={source:'ablesci',status:'querying',message:'正在预检科研通求助'};item.attempts.push(attempt);await progress(attempt.message);
      // Reuse the existing query/quote/publish queue, including budget and duplicate protections.
      const result=await this.execute({...j,action:'query',args:{accountId:account.id,keyword:identity.doi||x.keyword,kind:'article',...(x.note!==undefined?{note:x.note}:{}),...(x.remark!==undefined?{remark:x.remark}:{}),_acquireTaskId:item.id}});
      const task=result.task;
      if(result.reused&&task.status==='draft'&&p.autoPublish&&task.point<=p.maxPoints){await this.enqueue('publish',{taskId:task.id});result.requiresPublish=false;}
      if(task.id!==item.id){task.attempts=item.attempts;task.acquisition=true;this.store.state.tasks=this.store.state.tasks.filter(t=>t.id!==item.id);}
      item=task;attempt.status=task.assistId?'waiting':result.requiresPublish===false?'queued':'draft';attempt.message=task.assistId?'已有求助，继续等待应助':result.requiresPublish===false?'已排队发布科研通求助':result.overBudget?'报价超过悬赏上限，保留草稿':'已生成草稿，按默认习惯等待发布';
      await progress(attempt.message);
      return {...result,task,status:attempt.status,source:'ablesci'};
    }catch(e){if(item&&item.status==='acquiring'){item.status='not_found';item.acquisitionMessage=e.message;await this.store.save();}throw e;}
    finally{client.close();}
  }
  async download(client,t,fileId,p,overrides={}) {
    const f=t.files.find(f=>f.id===fileId); if (!f) throw new Error('文件不属于当前求助');
    if (f.path) { try { if ((await stat(f.path)).size===f.bytes) return {file:f,cached:true}; } catch{} }
    const detail=await client.detail(t.assistId); if(!detail.files.some(x=>x.id===fileId)) throw new Error('科研通已无此文件');
    t.downloading=true; delete f.downloadError; await this.store.save();
    try {
      const options=validatePreferences(overrides.speed!==undefined?{speed:overrides.speed}:{},{...p,speed:t.speed||p.speed});
      const info=await client.downloadInfo(fileId,options.speed);
      f.downloadPolicy=info.policy;await this.store.save();
      const response=await client.downloadResponse(info.url);
      const dir=resolve(p.downloadDirectory||join(this.store.directory,'downloads'),t.id); await mkdir(dir,{recursive:true});
      const filename=safeName(f.name); const target=join(dir,`${fileId}-${filename}`); const tmp=target+'.part'; let bytes=0; const hash=createHash('sha256');
      const meter=new Transform({ transform(chunk,enc,cb){ bytes+=chunk.length; hash.update(chunk); cb(null,chunk); } });
      await pipeline(Readable.fromWeb(response.body),meter,createWriteStream(tmp,{mode:0o600}));
      const expected=Number(response.headers.get('content-length')); if (!bytes || (expected>0 && expected!==bytes)) throw new Error('文件下载不完整');
      if (/\.pdf$/i.test(filename)) { const file=await import('node:fs/promises').then(fs=>fs.open(tmp)); try{const b=Buffer.alloc(5);await file.read(b,0,5,0);if(b.toString()!=='%PDF-')throw new Error('下载内容不是有效 PDF');}finally{await file.close();} }
      await rename(tmp,target); Object.assign(f,{path:target,bytes,sha256:hash.digest('hex'),downloadedAt:now(),downloadPolicy:info.policy});
      if((t.acceptance||p.acceptance)==='after_download')await this.enqueue('accept',{taskId:t.id,fileId});
      return {file:f};
    } catch(e){f.downloadError=e.message;throw e;}finally{t.downloading=false;await this.store.save();}
  }
  async executeSupplement(j) {
    const client=this.supplementFactory(this.store.preferences.proxy);let item;
    try{
      if(j.action==='supplement_search'){
        item={id:randomUUID(),jobId:j.id,createdAt:now(),...j.args,status:'resolving',files:[],checked:0,total:0};this.store.state.supplements.unshift(item);await this.store.save();
        await client.search(j.args,async(result,message)=>{Object.assign(item,result,{message,updatedAt:now()});j.message=message;await this.store.save();},()=>this.stopped);
        return {search:item};
      }
      item=this.supplement(j.args.searchId);item.downloading=true;const results=[];
      for(const id of j.args.fileIds){
        const file=item.files.find(f=>f.id===id);
        if(file.path){try{if((await stat(file.path)).size===file.bytes){results.push({fileId:id,cached:true,path:file.path});continue;}}catch{}}
        delete file.downloadError;file.bytesDownloaded=0;j.message=`正在下载 ${file.name}`;await this.store.save();
        try{
          const response=await client.downloadResponse(item.pii,id);
          const dir=resolve(this.store.preferences.downloadDirectory||join(this.store.directory,'downloads'),'elsevier',item.id);await mkdir(dir,{recursive:true});
          const target=join(dir,safeName(file.name));const tmp=target+'.part';let bytes=0;let prefix=Buffer.alloc(0);
          const meter=new Transform({transform(chunk,encoding,callback){bytes+=chunk.length;file.bytesDownloaded=bytes;if(prefix.length<1024)prefix=Buffer.concat([prefix,chunk.subarray(0,1024-prefix.length)]);callback(null,chunk);}});
          await pipeline(Readable.fromWeb(response.body),meter,createWriteStream(tmp,{mode:0o600}));
          const expected=Number(response.headers.get('content-length'));if(!bytes||(expected>0&&bytes!==expected))throw new Error('补充材料下载不完整，请重试');
          if(/^\s*(?:<!doctype html|<html|\{\s*")/i.test(prefix.toString('utf8')))throw new Error('出版社返回了网页，未保存为补充材料');
          if(/\.pdf$/i.test(file.name)&&prefix.subarray(0,5).toString()!=='%PDF-')throw new Error('下载内容不是有效 PDF');
          await rename(tmp,target);Object.assign(file,{path:target,bytes,downloadedAt:now()});results.push({fileId:id,path:target,bytes});
        }catch(e){file.downloadError=e.message;results.push({fileId:id,error:e.message});}
        await this.store.save();
      }
      const failed=results.filter(r=>r.error).length;if(failed)throw new Error(`${results.length-failed} 个下载完成，${failed} 个失败；可重试失败文件`);
      return {searchId:item.id,files:results};
    }catch(e){if(item&&j.action==='supplement_search'){item.status='failed';item.message=e.message;}throw e;}
    finally{if(item)item.downloading=false;await this.store.save();client.close();}
  }
  async read({taskId,searchId,fileId,startPage=1,endPage=startPage+4}) {
    const t=searchId?this.supplement(searchId):this.task(taskId);const f=t.files.find(f=>f.id===fileId);if(!f?.path)throw new Error('文件尚未下载');
    if(!Number.isInteger(startPage)||!Number.isInteger(endPage)||startPage<1||endPage<startPage||endPage-startPage>19)throw new Error('一次读取 1–20 页');
    if(extname(f.path).toLowerCase()!=='.pdf')return {path:f.path,name:f.name,message:'此文件保留原格式，请用相应文件工具读取'};
    const { getDocument }=await import('pdfjs-dist/legacy/build/pdf.mjs');const doc=await getDocument({data:new Uint8Array(await readFile(f.path)),useSystemFonts:true,isEvalSupported:false}).promise;
    try{ const pages=[];let remaining=50000;for(let n=startPage;n<=Math.min(endPage,doc.numPages);n++){const p=await doc.getPage(n);const c=await p.getTextContent();const full=c.items.map(x=>x.str+(x.hasEOL?'\n':' ')).join('');const content=full.slice(0,remaining);remaining-=content.length;pages.push({page:n,text:content,truncated:content.length<full.length});if(remaining<=0)break;}return {path:f.path,totalPages:doc.numPages,pages,needsOCR:pages.every(p=>p.text.trim().length<30),nextPage:pages.at(-1)?.page<doc.numPages?pages.at(-1).page+1:null};}finally{await doc.destroy();}
  }
  async taskSettings(x) {
    const t=this.task(x.taskId);
    if(t.status==='ready')throw new Error('直接获取的全文无需设置科研通采纳或置顶');
    if(x.assistId){if(!/^[A-Za-z0-9]+$/.test(x.assistId))throw new Error('求助 ID 无效');await this.withAccount(t.accountId,async c=>{if(!(await c.sync()).some(i=>i.assistId===x.assistId))throw new Error('未在此账号最近求助中找到该编号');});const other=this.store.state.tasks.find(o=>o.id!==t.id&&o.accountId===t.accountId&&o.assistId===x.assistId);if(other){if(!['draft','publish_unknown'].includes(t.status))throw new Error('此科研通编号已有任务');this.store.state.tasks=this.store.state.tasks.filter(o=>o.id!==other.id);t.files=other.files;}t.assistId=x.assistId;t.assistUrl=`${BASE}/assist/detail?id=${x.assistId}`;t.status='unknown';}
    const p=this.prefs(this.account(t.accountId));const patch=Object.fromEntries(['speed','acceptance','autoUrgent','urgentAfterMinutes','urgentHours','urgentBidPoints','maxUrgentPoints'].filter(k=>x[k]!==undefined).map(k=>[k,x[k]]));const checked=validatePreferences(patch,p);for(const k of Object.keys(patch))t[k]=checked[k];
    for(const k of ['monitor','autoDownload'])if(x[k]!==undefined){if(typeof x[k]!=='boolean')throw new Error('任务设置格式错误');t[k]=x[k];}
    if(x.monitor){t.nextCheckAt=Date.now();t.monitorUntil=Date.now()+p.monitorHours*3600000;}
    if(x.fileId&&x.verified!==undefined){const f=t.files.find(f=>f.id===x.fileId);if(!f?.path)throw new Error('请先下载再核对');const note=text(x.verificationNote,1000);f.verified=x.verified===true;f.verificationNote=note;if(f.verified&&(t.acceptance||p.acceptance)==='after_verified')await this.enqueue('accept',{taskId:t.id,fileId:f.id});}
    await this.store.save();return {task:t};
  }
  async tick() {
    if(this.running||this.stopped)return;
    const stamp=Date.now();const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date());
    for(const a of this.store.accounts)if(a.enabled&&a.status!=='expired'&&a.autoSign&&a.lastSignDate!==day()&&clock>=this.prefs(a).signTime&&(!a.lastSignAttempt||stamp-a.lastSignAttempt>3600000)){a.lastSignAttempt=stamp;await this.enqueue('sign',{accountId:a.id});}
    for(const t of this.store.state.tasks)if(t.monitor&&t.assistId&&t.nextCheckAt<=stamp){if(t.monitorUntil<stamp){t.monitor=false;continue;}const a=this.store.accounts.find(a=>a.id===t.accountId);if(a?.enabled&&a.status!=='expired'){t.nextCheckAt=stamp+this.prefs(a).pollSeconds*1000;await this.enqueue('refresh',{taskId:t.id});}}
    await this.store.save();
  }
  async call(action,args={}) {
    if(action==='state')return this.snapshot();
    if(action==='login_start')return this.startLogin(args);
    if(action==='login_poll')return this.pollLogin(args);
    if(action==='login_password')return this.passwordLogin(args);
    if(action==='captcha')return this.captcha(args);
    if(action==='settings')return this.settings(args);
    if(action==='account_update')return this.updateAccount(args);
    if(action==='read')return this.read(args);
    if(action==='points')return this.points(args);
    if(action==='task_update')return this.taskSettings(args);
    if(action==='job'){const j=this.store.state.jobs.find(j=>j.id===args.jobId);if(!j)throw new Error('操作不存在');return cleanJob(j);}
    return this.enqueue(action,args);
  }
}
