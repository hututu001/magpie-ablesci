import { load } from 'cheerio';
import { BASE, parsePoints } from './protocol.mjs';

export const beijingDay = () => new Date(Date.now()+8*3600000).toISOString().slice(0,10);
export function pointRange({from,to}={}) {
  to ||= beijingDay();
  const valid=date=>typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date;
  if(!valid(to))throw new Error('统计日期无效');
  from ||= new Date(Date.parse(`${to}T00:00:00Z`)-29*86400000).toISOString().slice(0,10);
  if(!valid(from)||from>to||to>beijingDay())throw new Error('请选择截至今天的有效日期范围');
  return {from,to};
}
export function pointCategory(description) {
  for(const [pattern,name] of [[/签到/,'签到'],[/高速|加速|下载/,'下载'],[/置顶|竞价/,'置顶'],[/退还|返还|退回/,'退回'],[/应助|采纳/,'应助与采纳'],[/求助|悬赏/,'求助'],[/捐赠|充值/,'捐赠'],[/邀请/,'邀请']])if(pattern.test(description))return name;
  return '其他';
}
export function parsePointPage(html,page=1) {
  const $=load(html);const table=$('table').filter((_,el)=>$(el).find('tbody').length).first();
  if(!table.length)throw new Error('科研通积分页面结构发生变化，无法读取明细');
  const rows=[];
  table.find('tbody tr').each((_,tr)=>{
    const cells=$(tr).children('td');if(cells.length<3){if(/暂无|没有|未找到|No results/i.test($(tr).text()))return;throw new Error('科研通积分明细格式异常');}
    const timeText=cells.eq(0).text().trim();const value=cells.eq(1).text().replace(/[,，\s]/g,'').replace('−','-');
    const time=timeText.replace(' ','T')+'+08:00';
    if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timeText)||!Number.isFinite(Date.parse(time))||new Date(Date.parse(time)+8*3600000).toISOString().slice(0,19)!==timeText.replace(' ','T')||!/^[-+]?\d+$/.test(value)||!Number.isSafeInteger(Number(value)))throw new Error('积分时间或分值无法解析，已停止统计');
    const description=cells.eq(2).text().replace(/\s+/g,' ').trim();let link='';
    const href=cells.eq(2).find('a[href]').first().attr('href');if(href){const u=new URL(href,BASE);if(['https:','http:'].includes(u.protocol)&&['www.ablesci.com','ablesci.com'].includes(u.hostname)&&!u.username&&!u.password){u.protocol='https:';link=u.href;}}
    rows.push({time,delta:Number(value),description,link,category:pointCategory(description),sourceId:$(tr).attr('data-key')||''});
  });
  if(!rows.length&&!/暂无|没有|未找到|No results/i.test(table.text()))throw new Error('未返回可识别的积分明细');
  let totalPages=page;$('a[href]').each((_,a)=>{if(!$(a).closest('.pagination').length&&!/尾页/.test($(a).text())&&$(a).attr('rel')!=='last')return;const n=Number(new URL($(a).attr('href'),BASE).searchParams.get('page'));if(Number.isInteger(n)&&n>totalPages)totalPages=n;});
  const balance=parsePoints(html)??Number($.text().match(/您当前的总积分为[：:]\s*([\d,]+)/)?.[1]?.replace(/,/g,''));
  return {rows,totalPages,currentPoints:Number.isFinite(balance)?balance:null};
}
export async function syncPoints(client,range,onProgress,stopped=()=>false) {
  const ledger={...pointRange(range),rows:[],complete:false,page:0,totalPages:1,updatedAt:null};
  const seen=new Set();let previous=[];
  const get=async page=>parsePointPage(await client.request(`/my/point?page=${page}&per-page=10`),page);
  for(let page=1;page<=ledger.totalPages;page++){
    if(stopped())throw new Error('积分读取已中断，请重新获取');
    const data=await get(page);
    if(previous.length&&data.rows.length&&data.rows[0].time>=previous.at(-1).time){
      const check=await get(page-1);
      if(JSON.stringify(check.rows)!==JSON.stringify(previous))throw new Error('读取期间积分流水发生变化，已有结果仅为部分统计，请重新获取');
    }
    ledger.page=page;ledger.totalPages=data.totalPages;
    if(page===1)ledger.currentPoints=data.currentPoints;
    for(const [index,row] of data.rows.entries()){
      const date=row.time.slice(0,10);if(date<ledger.from||date>ledger.to)continue;
      const key=row.sourceId?`id:${row.sourceId}`:`page:${page}:${index}`;
      if(!seen.has(key)){ledger.rows.push({...row,key});seen.add(key);}
    }
    ledger.complete=!data.rows.length||data.rows.at(-1).time.slice(0,10)<ledger.from||page>=data.totalPages;
    ledger.updatedAt=new Date().toISOString();await onProgress(ledger);
    if(ledger.complete)break;
    previous=data.rows;await new Promise(resolve=>setTimeout(resolve,250));
  }
  return ledger;
}
export function pointStatistics(ledger,range={},page=1) {
  const {from,to}=pointRange(range);if(!Number.isInteger(page)||page<1)throw new Error('积分明细页码无效');
  const rows=(ledger?.rows||[]).filter(r=>r.time.slice(0,10)>=from&&r.time.slice(0,10)<=to);
  let income=0,expense=0;const daily=new Map();const categories=new Map();
  for(const r of rows){income+=Math.max(0,r.delta);expense+=Math.max(0,-r.delta);const date=r.time.slice(0,10);const d=daily.get(date)||{date,income:0,expense:0,net:0};d.income+=Math.max(0,r.delta);d.expense+=Math.max(0,-r.delta);d.net+=r.delta;daily.set(date,d);const c=categories.get(r.category)||{category:r.category,income:0,expense:0,count:0};c.income+=Math.max(0,r.delta);c.expense+=Math.max(0,-r.delta);c.count++;categories.set(r.category,c);}
  return {from,to,income,expense,net:income-expense,count:rows.length,currentPoints:ledger?.currentPoints??null,complete:!!ledger?.complete&&ledger.from<=from&&ledger.to>=to,updatedAt:ledger?.updatedAt||null,readPages:ledger?.page||0,totalPages:ledger?.totalPages||0,daily:[...daily.values()].sort((a,b)=>a.date.localeCompare(b.date)),categories:[...categories.values()],page,pages:Math.max(1,Math.ceil(rows.length/30)),rows:rows.slice((page-1)*30,page*30)};
}
