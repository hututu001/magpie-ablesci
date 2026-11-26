import { load } from 'cheerio';
import { CookieJar } from 'tough-cookie';
// Load the installed package in Bun too, so proxy and test dispatchers share Node behavior.
import { fetch, ProxyAgent } from 'undici/index.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const BASE = 'https://www.ablesci.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36';
export const plain = v => load(String(v ?? '')).text().trim();
export function csrf(html) {
  const $ = load(html); const value = $('meta[name="csrf-token"]').attr('content') || $('input[name="_csrf"],#g_csrf_token,#csrf-val').attr('value');
  if (!value) throw new Error('科研通页面没有返回 CSRF，可能需要重新登录');
  return { name: $('meta[name="csrf-param"]').attr('content') || '_csrf', value };
}
export function success(data) { if (Number(data?.code) !== 0) throw new Error(plain(data?.msg || data?.content_html || '科研通未确认操作成功').slice(0, 500)); return data; }
export function parseIdentity(home, info) {
  const ids = (html, sel) => {
    const $ = load(html); const all = new Set();
    $(sel).each((_, el) => { const u = new URL($(el).attr('href') || '', BASE); const id = u.searchParams.get('id'); if (u.origin === BASE && u.pathname === '/user/home' && /^[\w-]{1,64}$/.test(id || '')) all.add(id); });
    if (all.size !== 1) throw new Error('无法确认科研通账号身份'); return [...all][0];
  };
  const uid = ids(home, '.fly-home.fly-panel a[href]');
  if (uid !== ids(info, 'a.user-link[href]')) throw new Error('账号身份不一致，请重新登录');
  const $ = load(info);
  return { uid, email: $.text().match(/[\w.+-]+@[\w.-]+\.[A-Za-z]+/)?.[0] || '' };
}
export function parseDetail(html) {
  const $ = load(html); const found = new Map();
  $('a[href*="/assist/download?id="],input.assist-file-id[value]').each((_, el) => {
    const e = $(el); const id = e.is('input') ? e.attr('value') : (e.attr('href') || '').match(/[?&]id=([A-Za-z0-9]+)/)?.[1];
    if (!/^[A-Za-z0-9]+$/.test(id || '')) return;
    const c = e.closest('.file-info'); const next = { id, name: c.find('.name').text().trim() || e.text().trim() || `${id}.bin`, size: c.find('.size').text().trim(), status: c.find('.assistfile-badge').text().trim() };
    const old = found.get(id);
    if (!old || !['点击下载', '下载', '下载文件', `${id}.bin`].includes(next.name)) found.set(id, { ...old, ...next });
  });
  const labels = { '求助中': 'waiting', '待确认': 'uploaded', '已完成': 'finished', '已完结': 'finished', '已关闭': 'closed', '关闭': 'closed', '已驳回': 'rejected', '被驳回': 'rejected', '举报中': 'reported' };
  let status = 'unknown';
  $('.assist-badge').each((_, e) => { const text = $(e).text().trim(); if (labels[text]) status = labels[text]; else for (const [suffix, value] of Object.entries({ waiting: 'waiting', uploaded: 'uploaded', finished: 'finished', closed: 'closed', rejected: 'rejected', report: 'reported' })) if ($(e).hasClass(`assist-badge-${suffix}`)) status = value; });
  const messages = [];
  $('.layui-timeline-item').each((_, el) => { const e = $(el); const content = e.find('.assist-log-message-content').text().trim(); if (content) messages.push({ id: e.attr('id') || '', author: e.find('.timeline-user .user-name').first().text().trim(), content }); });
  return { status, files: [...found.values()], messages };
}
export function parsePoints(html) {
  const raw=load(html)('#user-point-now').first().text().replace(/,/g,'').trim();
  return /^\d+$/.test(raw)?Number(raw):null;
}
export function downloadPolicy(points, mode) {
  if(!['normal','free_first','paid_allowed'].includes(mode))throw new Error('下载方式无效');
  const balance=Number.isSafeInteger(points)&&points>=0?points:null;
  if(mode==='normal')return {highspeed:false,estimatedCost:0,balance,reason:'按设置申请普通下载'};
  if(balance!==null&&balance>=500)return {highspeed:true,estimatedCost:0,balance,reason:`当前账号 ${balance} 积分（≥500），免费高速下载`};
  if(mode==='paid_allowed')return {highspeed:true,estimatedCost:2,balance,reason:'允许积分加速：每文件首次高速下载 2 积分，同文件重复不再扣分，实际扣分由科研通判定'};
  return {highspeed:false,estimatedCost:0,balance,reason:balance===null?'未能读取当前账号积分，按仅免费设置申请普通下载':`当前账号 ${balance} 积分（<500），未允许积分加速，申请普通下载`};
}
export function parseUrgentQuote(html, {urgentHours=2,urgentBidPoints=0}={}) {
  const $=load(html);const input=$('input[name="bid_point"]');const form=input.closest('form');
  if(!form.length)throw new Error('当前求助没有可用的置顶表单');
  const body=form.text().replace(/\s+/g,' ');
  const number=re=>{const m=body.match(re);return m?Number(m[1]):null;};
  const currentPoint=number(/悬赏积分\s*[：:]?\s*(\d+)/);
  const minimum=number(/最低悬赏积分为\s*(\d+)\s*分/);
  const extra=number(/当前求助需要补充\s*(\d+)\s*分/)??(minimum!==null&&currentPoint!==null?Math.max(0,minimum-currentPoint):null);
  const hourly=number(/每(?:个)?小时[^。；]{0,20}?(?:扣除|消耗|需要|需|支付|费用[为是：:]?)\s*(\d+)\s*(?:个)?积分/)??number(/(\d+)\s*(?:个)?积分\s*[\/／]\s*小时/);
  const minimumBid=number(/最低要求是\s*(\d+)\s*分/);
  const candidates=[minimumBid,Number(input.attr('min')),Number(input.attr('value'))];
  $('.min-bid-point,.bid-min-point').each((_,el)=>{const n=$(el).text().match(/\d+/);if(n)candidates.push(Number(n[0]));});
  const bid=Math.max(urgentBidPoints,...candidates.filter(n=>Number.isFinite(n)&&n>=0));
  if(!Number.isInteger(urgentHours)||urgentHours<1||urgentHours>48||!Number.isInteger(urgentBidPoints)||urgentBidPoints<0)throw new Error('置顶时长或竞价格式错误');
  if(extra===null||hourly===null||!Number.isInteger(bid)||bid<1)throw new Error('未能从当前页面确认完整置顶费用；请在科研通查看规则后再试');
  return {bidPoints:bid,hours:urgentHours,extraPoints:extra,hourlyPoints:hourly,expectedCost:extra+bid+urgentHours*hourly};
}
export async function publicURL(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('文件地址必须是公共 HTTPS 地址');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!ips.length || ips.some(({ address: a }) => /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|::|fc|fd|fe80|ff)/i.test(a))) throw new Error('文件地址不能指向本机或内网');
  return u;
}
export class Session {
  constructor(cookies, proxy = '') { this.jar = cookies ? CookieJar.deserializeSync(cookies) : new CookieJar(); this.dispatcher = proxy ? new ProxyAgent(proxy) : undefined; }
  close() { void this.dispatcher?.close(); }
  cookies() { return this.jar.serializeSync(); }
  async request(path, { form, referer = BASE, auth = true, signal } = {}) {
    const u = new URL(path, BASE); if (u.origin !== BASE) throw new Error('账号请求仅允许科研通官方域名');
    const res = await fetch(u, { method: form ? 'POST' : 'GET', redirect: 'manual', dispatcher: this.dispatcher,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', 'X-Requested-With': 'XMLHttpRequest', Cookie: this.jar.getCookieStringSync(u.href), Referer: referer, ...(form ? { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(Object.entries(form).filter(([,v]) => v !== undefined && v !== null).map(([k,v]) => [k,String(v)])) : undefined });
    for (const c of res.headers.getSetCookie()) this.jar.setCookieSync(c, u.href);
    const text = await res.text();
    if (auth && (res.status === 401 || (res.headers.get('location') || '').includes('/site/login') || load(text)('form#login-form,form[action="/site/login"]').length)) throw Object.assign(new Error('科研通登录已过期，请重新登录'), { code: 'LOGIN_EXPIRED' });
    if (!res.ok) throw new Error(`科研通返回 HTTP ${res.status}`);
    return text;
  }
  async json(path, opts) { const text = await this.request(path, opts); try { return JSON.parse(text); } catch { throw new Error('科研通未返回有效 JSON'); } }
  async identity(expected) {
    const home = await this.request('/my/home'); const info = await this.request('/my/info'); const who = parseIdentity(home, info);
    if (expected && who.uid !== expected) throw new Error('登录身份与任务账号不一致，已停止');
    return who;
  }
  async profile() { const html=await this.request('/');const $ = load(html); return { name: $('.able-head-user-vip-username').first().text().trim(), points:parsePoints(html), signDays: $('#sign-count').text().trim() }; }
  async query(keyword) {
    const page = await this.request('/assist/create'); const c = csrf(page);
    const item = success(await this.json('/assist/onekey-query', { form: { onekey: keyword, [c.name]: c.value }, referer: BASE + '/assist/create' })).data || {};
    return { title: item.title || '', doi: item.doi || '', url: item.url || '', type: String(item.type || '1'), authors: item.authors || '', journal: item.journal || '' };
  }
  fields(task, token) { return { [token.name]: token.value, onekey: task.keyword, 'Assist[doi]': task.doi || '', 'Assist[title]': task.title, 'Assist[url]': task.url || '', 'Assist[type]': task.type || '1', 'Assist[point]': String(task.point || 10), 'Assist[note]': task.note || '', 'Assist[remark]': task.remark || '', 'Assist[suppl]': task.kind === 'supplement' ? '1' : '0', 'Assist[close_at]': '' }; }
  async quote(task) {
    const c = csrf(await this.request('/assist/create'));
    const q = await this.json('/assist/query-lowest-point', { form: { doi: task.doi, url: task.url, [c.name]: c.value } });
    if (q.code !== undefined && ![0, 2].includes(Number(q.code))) success(q);
    const point = Math.max(Number(q.point) || 10, task.kind === 'supplement' ? (Number(q.point) || 10) * 2 : 0, Number(task.point) || 0);
    const check = await this.precheck({ ...task, point }, c);
    return Math.max(point, Number(check.point) || 0);
  }
  async precheck(task, c) {
    const q = await this.json('/assist/check-before-assist-create', { form: { title: task.title, doi: task.doi, url: task.url, point: task.point, [c.name]: c.value }, referer: BASE + '/assist/create' });
    if (![0, 2].includes(Number(q.code))) success(q); return q;
  }
  async publish(task, markSent) {
    const c = csrf(await this.request('/assist/create')); const check = await this.precheck(task, c);
    if (Number(check.point) > task.point) throw new Error('所需积分已变化，请重新预检');
    await markSent();
    const result = success(await this.json('/assist/create', { form: this.fields(task, c), referer: BASE + '/assist/create' }));
    const data = result.data || {}; const url = typeof data === 'string' ? data : data.url || result.url || '';
    const id = new URL(url || '/', BASE).searchParams.get('id');
    if (!/^[A-Za-z0-9]+$/.test(id || '')) throw new Error('发布可能已成功，但未取得求助 ID；请同步记录核实');
    return { assistId: id, assistUrl: `${BASE}/assist/detail?id=${id}` };
  }
  async detail(id) { if (!/^[A-Za-z0-9]+$/.test(id)) throw new Error('求助编号无效'); return parseDetail(await this.request(`/assist/detail?id=${id}`)); }
  async sync() {
    const $ = load(await this.request('/my/assist-my')); const map = new Map();
    $('a[href*="/assist/detail?id="]').each((_, e) => { const id = new URL($(e).attr('href'), BASE).searchParams.get('id'); if (/^[A-Za-z0-9]+$/.test(id || '')) map.set(id, { assistId: id, title: $(e).text().trim() }); });
    return [...map.values()];
  }
  async accept(assistId, fileId, note, markSent) {
    const page = await this.request(`/assist/detail?id=${assistId}`); const detail = parseDetail(page);
    if (!detail.files.some(f => f.id === fileId)) throw new Error('文件不属于此求助');
    if (/已(?:被)?采纳/.test(detail.files.find(f=>f.id===fileId).status)) return { message: '已经采纳' };
    const c = csrf(page); await markSent();
    return success(await this.json('/assist/file-handle', { form: { [c.name]: c.value, assist_file_id: fileId, note, type: 'accept' }, referer: `${BASE}/assist/detail?id=${assistId}` }));
  }
  async urgentQuote(assistId,options) { return parseUrgentQuote(await this.request(`/assist/stick?id=${assistId}`),options); }
  async urgent(assistId,options,limit,markSent) {
    const page=await this.request(`/assist/stick?id=${assistId}`);const c=csrf(page);const quote=parseUrgentQuote(page,options);
    if(quote.expectedCost>limit)throw new Error(`置顶预计需 ${quote.expectedCost} 积分，超过上限 ${limit}`);
    await markSent(quote);
    success(await this.json('/assist/stick',{form:{[c.name]:c.value,id:assistId,bid_point:quote.bidPoints,stick_hour:quote.hours},referer:`${BASE}/assist/stick?id=${assistId}`}));
    return {quote,message:'已提交紧急置顶'};
  }
  async message(assistId, content, replyId, markSent) {
    const page = await this.request(`/assist/detail?id=${assistId}`); const c = csrf(page);
    if (replyId && !parseDetail(page).messages.some(m => m.id === replyId)) throw new Error('回复目标不属于当前求助');
    await markSent();
    return success(await this.json('/assist/create-message', { form: { [c.name]: c.value, id: assistId, content, type: replyId ? 'reply-message' : 'message', reply_id: replyId || '' }, referer: `${BASE}/assist/detail?id=${assistId}` }));
  }
  async downloadInfo(fileId, mode) {
    if(!/^[A-Za-z0-9]+$/.test(fileId||''))throw new Error('文件编号无效');
    const page = await this.request(`/assist/download?id=${fileId}`); const c = csrf(page);
    let points=parsePoints(page);
    if(points===null&&mode!=='normal')points=(await this.profile()).points;
    const policy = downloadPolicy(points, mode);
    const data = success(await this.json('/file/request-download-token', { form: { [c.name]: c.value, highspeed: policy.highspeed ? '1' : '0', type: 'assistFile', id: fileId, file_server: page.match(/file_server\s*=\s*["']?(\d+)/)?.[1] || '8' }, referer: `${BASE}/assist/download?id=${fileId}` })).data;
    if (!data?.host || !data?.token) throw new Error('科研通没有返回下载地址');
    const u = await publicURL(data.host); u.searchParams.set('token', data.token); return { url: u.href, policy };
  }
  async downloadResponse(url) {
    for (let i = 0; i < 6; i++) {
      const u = await publicURL(url); const res = await fetch(u, { dispatcher: this.dispatcher, redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
      if ([301,302,303,307,308].includes(res.status)) { const next = res.headers.get('location'); await res.body?.cancel(); if (!next) throw new Error('下载跳转无地址'); url = new URL(next, u).href; continue; }
      if (!res.ok || /text\/html|application\/json/i.test(res.headers.get('content-type') || '')) { await res.body?.cancel(); throw new Error(`文件下载失败 HTTP ${res.status}`); } return res;
    } throw new Error('文件下载跳转次数过多');
  }
}
