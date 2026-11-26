// Adapted from hututu001/elsevier-supplement-finder. See THIRD_PARTY_NOTICES.md.
import { load } from 'cheerio';
import { fetch, ProxyAgent } from 'undici/index.js';

export const EXTENSIONS=['pdf','doc','docx','xls','xlsx','ppt','pptx','csv','zip','mp4','mov','jpg','tif','png','gif','jpeg','tiff'];
const publishers=new Set(['www.sciencedirect.com','sciencedirect.com','linkinghub.elsevier.com','api.elsevier.com']);
const hosts=new Set([...publishers,'doi.org','dx.doi.org','api.crossref.org']);
const articleURL=pii=>`https://www.sciencedirect.com/science/article/pii/${pii}`;
export function extractPII(input) {
  let value=String(input||'');for(let i=0;i<3;i++){
    const plain=value.match(/(?<![A-Za-z0-9])(S\d{15,20}X?)(?![A-Za-z0-9])/i);if(plain)return plain[1].toUpperCase();
    const formatted=value.match(/(?<![A-Za-z0-9])(S\d{4}-\d{4}\(\d{2}\)\d{5}-[\dX])(?![A-Za-z0-9])/i);if(formatted)return formatted[1].replace(/[-()]/g,'').toUpperCase();
    try{const u=new URL(value);const n=u.pathname.match(/\/(?:pii|retrieve\/pii|article\/(?:abs\/)?pii)\/(\d{15,20}X?)(?![A-Za-z0-9])/i);if(publishers.has(u.hostname)&&n)return 'S'+n[1].toUpperCase();}catch{}
    try{value=decodeURIComponent(value);}catch{break;}
  }return '';
}
export function normalizeDOI(value) {let doi=String(value||'').replace(/\\\//g,'/');try{doi=decodeURIComponent(doi);}catch{}doi=doi.match(/10\.\d{4,9}\/[^\s"'<>]+/i)?.[0]?.split(/[?#]/)[0]?.replace(/[.,;，。；、\]】}>]+$/,'')||'';while(doi.endsWith(')')&&(doi.match(/\)/g)||[]).length>(doi.match(/\(/g)||[]).length)doi=doi.slice(0,-1);return doi.toLowerCase();}
const cleanTitle=value=>load(String(value||'')).text().normalize('NFKC').replace(/^\s*[【\[][^\]】]*(?:求助|补充材料|supplementary)[^\]】]*[\]】]\s*/i,'').replace(/\s+/g,' ').trim();
const titleKey=value=>cleanTitle(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
function publicTarget(value,attachments=false){const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||(u.port&&u.port!=='443')||!(attachments?u.hostname==='ars.els-cdn.com':hosts.has(u.hostname)))throw new Error('仅支持出版社与 Crossref 的公开地址');return u.href;}
export function attachment(pii,key){if(!/^S\d{15,20}X?$/.test(pii))throw new Error('PII 无效');const m=String(key).match(/^(\d{1,3})\.([a-z0-9]+)$/);if(!m||Number(m[1])<1||Number(m[1])>100||!EXTENSIONS.includes(m[2]))throw new Error('补充材料编号或格式无效');const name=`1-s2.0-${pii}-mmc${Number(m[1])}.${m[2]}`;return {id:`${Number(m[1])}.${m[2]}`,name,url:`https://ars.els-cdn.com/content/image/${name}`};}
export function searchOptions(input){const keyword=String(input.keyword||'').trim();if(!keyword||keyword.length>2000)throw new Error('请输入 DOI、PII、ScienceDirect 链接或完整标题');const maximum=input.maximum??11;const extensions=input.extensions??EXTENSIONS.slice(0,15);if(!Number.isInteger(maximum)||maximum<1||maximum>100||!Array.isArray(extensions)||!extensions.length||extensions.some(e=>!EXTENSIONS.includes(e)))throw new Error('附件编号范围为1–100，请选择有效文件格式');return {keyword,maximum,extensions:[...new Set(extensions)]};}
async function prefixOf(response,limit){const reader=response.body?.getReader();if(!reader)return Buffer.alloc(0);const parts=[];let length=0;try{while(length<limit){const {done,value}=await reader.read();if(done)break;const part=value.subarray(0,limit-length);parts.push(part);length+=part.length;}}finally{await reader.cancel();}return Buffer.concat(parts);}
const fileContent=(headers,prefix)=>prefix.length>0&&!/text\/html|application\/json/i.test(headers.get('content-type')||'')&&!/^\s*(?:<!doctype html|<html|\{\s*")/i.test(prefix.toString('utf8'));
function workPIIs(item){return [...new Set([...[item['alternative-id']||[]].flat(),item.URL,item.resource?.primary?.URL,...(item.link||[]).map(x=>x.URL)].map(extractPII).filter(Boolean))];}
export class Supplements {
  constructor(proxy=''){this.dispatcher=proxy?new ProxyAgent(proxy):undefined;}
  close(){void this.dispatcher?.close();}
  async response(url,{attachments=false,range,timeout=15000}={}){
    for(let i=0;i<6;i++){
      url=publicTarget(url,attachments);
      const r=await fetch(url,{dispatcher:this.dispatcher,redirect:'manual',signal:AbortSignal.timeout(timeout),headers:{'User-Agent':'Mozilla/5.0 ResearchLiterature/2.0','Accept-Encoding':'identity',...(attachments?{Referer:'https://www.sciencedirect.com/'}:{}),...(range?{Range:range}:{})}});
      if([301,302,303,307,308].includes(r.status)){const next=r.headers.get('location');await r.body?.cancel();if(!next)throw new Error('出版社跳转没有地址');url=new URL(next,url).href;if(!attachments&&extractPII(url))return {redirectPII:extractPII(publicTarget(url))};continue;}return r;
    }throw new Error('出版社跳转次数过多');
  }
  async metadata(url){const r=await this.response(url);if(r.redirectPII)return r;if(!r.ok){await r.body?.cancel();throw new Error(`HTTP ${r.status}`);}return {text:(await prefixOf(r,512000)).toString('utf8')};}
  async resolve(keyword,progress=async()=>{}){
    let pii=extractPII(keyword),doi=normalizeDOI(keyword),title=(!pii&&!doi&&!/^https?:/i.test(keyword))?cleanTitle(keyword):'';const errors=[];let source='input';
    const result=()=>({pii,doi,title,url:pii?articleURL(pii):'',source,errors,status:pii?'resolved':'not_found'});
    if(pii)return result();
    const work=async url=>{try{return JSON.parse((await this.metadata(url)).text).message;}catch(e){errors.push(e.message);return null;}};
    if(doi){await progress('正在按 DOI 读取书目信息');const item=await work(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);if(item){title=cleanTitle([item.title].flat()[0]);const ids=workPIIs(item);if(ids.length>1)return {...result(),status:'ambiguous'};if(ids.length===1){pii=ids[0];source='crossref_doi';return result();}}}
    if(title&&!doi){await progress('正在匹配完整标题');const data=await work(`https://api.crossref.org/works?${new URLSearchParams({'query.bibliographic':title,rows:'5',select:'DOI,title,link,resource,alternative-id'})}`);const matches=(data?.items||[]).filter(item=>[item.title].flat().some(t=>titleKey(t)===titleKey(title)));const ids=[...new Set(matches.flatMap(workPIIs))];const dois=[...new Set(matches.map(item=>normalizeDOI(item.DOI)).filter(Boolean))];if(ids.length>1||dois.length>1)return {...result(),status:'ambiguous'};if(ids.length===1){pii=ids[0];doi=dois[0]||'';source='crossref_title';return result();}doi=dois[0]||'';}
    const targets=[];if(/^https?:/i.test(keyword)){try{targets.push(publicTarget(keyword.replace(/^http:/,'https:')));}catch{}}
    if(doi)targets.push(`https://doi.org/${doi}`,`https://linkinghub.elsevier.com/retrieve/doi/${doi}`);
    await progress('正在检查出版社文献标识');
    for(const url of [...new Set(targets)])try{
      const r=await this.metadata(url);if(r.redirectPII){pii=r.redirectPII;source='publisher';break;}
      const $=load(r.text);$('script,style,noscript').remove();if(/article locator error|article not recognized|page not found|access denied|verify you are human/i.test($.text()))continue;
      const pageDOIs=$('meta[name="citation_doi"]').map((_,e)=>normalizeDOI($(e).attr('content'))).get();if(doi&&pageDOIs.length&&!pageDOIs.includes(doi))continue;
      const ids=[...new Set($('meta[name="citation_pii"],meta[name="dc.identifier"],meta[property="og:url"],link[rel="canonical"]').map((_,e)=>extractPII($(e).attr('content')||$(e).attr('href'))).get().filter(Boolean))];if(ids.length===1){pii=ids[0];source='publisher';break;}
    }catch(e){errors.push(e.message);}
    return {...result(),status:pii?'resolved':errors.length?'unavailable':'not_found'};
  }
  async probe(file){try{const r=await this.response(file.url,{attachments:true,range:'bytes=0-1023',timeout:8000});const size=Number(r.status===206?r.headers.get('content-range')?.split('/').at(-1):r.headers.get('content-length'))||0;const prefix=await prefixOf(r,1024);return {...file,size,status:[404,410].includes(r.status)?'missing':r.ok&&fileContent(r.headers,prefix)?'found':'uncertain',reason:r.ok?'':`HTTP ${r.status}`};}catch(e){return {...file,size:0,status:'uncertain',reason:e.message};}}
  async search(input,onProgress,stopped=()=>false){const options=searchOptions(input);const result={...options,files:[],checked:0,total:0,status:'resolving'};await onProgress(result,'正在识别文献');Object.assign(result,await this.resolve(options.keyword,message=>onProgress(result,message)));if(!result.pii){await onProgress(result,result.status==='ambiguous'?'标题对应多个文献，请补充 DOI':'未能确认 PII，请补充原文链接或重试');return result;}
    const candidates=Array.from({length:options.maximum},(_,i)=>options.extensions.map(ext=>attachment(result.pii,`${i+1}.${ext}`))).flat();result.total=candidates.length;result.status='searching';
    for(let start=0;start<candidates.length;start+=12){if(stopped())throw new Error('查找已中断，请重新查找');const rows=await Promise.all(candidates.slice(start,start+12).map(f=>this.probe(f)));result.files.push(...rows.filter(f=>f.status!=='missing'));result.checked+=rows.length;await onProgress(result,`已检查 ${result.checked} / ${result.total} 个候选附件`);}
    result.files.sort((a,b)=>parseInt(a.id)-parseInt(b.id)||a.id.localeCompare(b.id));result.status=result.files.some(f=>f.status==='uncertain')?'partial':'done';await onProgress(result,result.status==='partial'?'查找完成，部分附件仍未确认':'查找完成');return result;
  }
  async downloadResponse(pii,key){const file=attachment(pii,key);const r=await this.response(file.url,{attachments:true,timeout:180000});if(!r.ok||/text\/html|application\/json/i.test(r.headers.get('content-type')||'')){await r.body?.cancel();throw new Error(`出版社文件下载失败 HTTP ${r.status}`);}return r;}
}
