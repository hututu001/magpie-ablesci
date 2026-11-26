import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const DEFAULTS = Object.freeze({
  defaultAccountId: '', kind: 'article', note: '', remark: '', maxPoints: 50,
  autoPublish: false, autoDownload: true, speed: 'free_first',
  acceptance: 'manual', allowMessages: false, signTime: '08:30', pollSeconds: 120,
  monitorHours: 72, downloadDirectory: '', proxy: '',
  autoUrgent: false, urgentAfterMinutes: 10, urgentHours: 2, urgentBidPoints: 0, maxUrgentPoints: 100,
  fulltextSources: ['openalex','unpaywall','europepmc','scihub'], fulltextFallback: true,
  unpaywallEmail: '', openalexApiKey: '', scihubMirrors: ['https://sci-hub.se','https://sci-hub.st'],
});
export const FULLTEXT_SOURCES = ['openalex','unpaywall','europepmc','scihub'];
export const GLOBAL_PREFERENCES = ['defaultAccountId','proxy','downloadDirectory','unpaywallEmail','openalexApiKey','scihubMirrors'];
export const dataDirectory = () => process.env.MAGPIE_ABLESCI_DATA_DIR || join(homedir(), '.local', 'share', 'magpie-ablesci');
function removeLegacyDownloadLimit(value, fallbackSpeed) {
  if (Number.isFinite(value.maxAccelerationPoints) && value.maxAccelerationPoints < 2 && (value.speed || fallbackSpeed) === 'paid_allowed') value.speed = 'free_first';
  delete value.maxAccelerationPoints;
  return value;
}
export function validatePreferences(input, base = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置必须是对象');
  const out = { ...base };
  delete out.maxAccelerationPoints;
  const enums = { kind: ['article', 'supplement'], speed: ['normal', 'free_first', 'paid_allowed'], acceptance: ['manual', 'after_download', 'after_verified'] };
  const nums = { maxPoints: [1, 1000000], pollSeconds: [60, 3600], monitorHours: [1, 168], urgentAfterMinutes:[1,1440],urgentHours:[1,48],urgentBidPoints:[0,100000],maxUrgentPoints:[0,100000] };
  for (const [k, v] of Object.entries(input)) {
    if(k==='maxAccelerationPoints')continue;
    if (!(k in DEFAULTS)) throw new Error(`未知设置：${k}`);
    if(k==='fulltextSources'){if(!Array.isArray(v)||v.some(s=>!FULLTEXT_SOURCES.includes(s))||new Set(v).size!==v.length)throw new Error('全文来源必须是无重复的有效来源列表');}
    else if(k==='scihubMirrors'){
      if(!Array.isArray(v)||v.length>5||v.some(s=>{try{const u=new URL(s);return u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||u.port;}catch{return true;}}))throw new Error('Sci-Hub 镜像请填写最多5个 HTTPS 站点根地址');
    }
    else if (enums[k]) { if (!enums[k].includes(v)) throw new Error(`无效设置：${k}`); }
    else if (nums[k]) { if (!Number.isInteger(v) || v < nums[k][0] || v > nums[k][1]) throw new Error(`设置超出范围：${k}`); }
    else if (typeof DEFAULTS[k] === 'boolean') { if (typeof v !== 'boolean') throw new Error(`设置需要开关值：${k}`); }
    else if (typeof v !== 'string' || v.length > 4000) throw new Error(`设置格式错误：${k}`);
    if (k === 'signTime' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error('签到时间使用 HH:mm');
    if (k === 'proxy' && v && !/^https?:\/\//.test(v)) throw new Error('代理填写 HTTP(S) 代理地址');
    if (k === 'unpaywallEmail' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))throw new Error('请填写有效的 Unpaywall 联系邮箱');
    out[k] = Array.isArray(v)?[...v]:v;
  }
  return out;
}
export class Store {
  constructor(directory = dataDirectory()) { this.directory = directory; this.chain = Promise.resolve(); }
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const [file, value] of Object.entries({ 'accounts.json': [], 'preferences.json': DEFAULTS, 'tasks.json': { tasks: [], jobs: [] } })) {
      try { await readFile(join(this.directory, file)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; await this.write(file, value); }
    }
    this.accounts = JSON.parse(await readFile(join(this.directory, 'accounts.json'), 'utf8'));
    this.preferences = validatePreferences(removeLegacyDownloadLimit(JSON.parse(await readFile(join(this.directory, 'preferences.json'), 'utf8'))));
    this.state = JSON.parse(await readFile(join(this.directory, 'tasks.json'), 'utf8'));
    this.state.points ||= {};
    this.state.supplements ||= [];
    if (!Array.isArray(this.accounts) || !Array.isArray(this.state.tasks) || !Array.isArray(this.state.jobs)) throw new Error('本地记录格式错误，请保留文件并检查');
    const accountSpeed=id=>this.accounts.find(a=>a.id===id)?.preferences?.speed||this.preferences.speed;
    for(const account of this.accounts)if(account.preferences)removeLegacyDownloadLimit(account.preferences,this.preferences.speed);
    for(const task of this.state.tasks)removeLegacyDownloadLimit(task,accountSpeed(task.accountId));
    for(const job of this.state.jobs)if(job.args)removeLegacyDownloadLimit(job.args,this.state.tasks.find(t=>t.id===job.args.taskId)?.speed||accountSpeed(job.args.accountId));
    return this;
  }
  async write(file, value) {
    const tmp = join(this.directory, `.${file}.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(tmp, join(this.directory, file));
  }
  save() {
    // ponytail: one writer for this local service; the HTTP service owns all state.
    const snapshots = [['accounts.json', this.accounts], ['preferences.json', this.preferences], ['tasks.json', this.state]].map(([f, v]) => [f, structuredClone(v)]);
    const run = this.chain.then(async () => { for (const [f, v] of snapshots) await this.write(f, v); });
    this.chain = run.catch(() => {}); return run;
  }
  publicAccounts() { return this.accounts.map(({ cookies, ...a }) => a); }
}
