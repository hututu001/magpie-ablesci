import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Service } from './service.mjs';

export const NAME = 'magpie-ablesci';
export const VERSION = '0.1.0';
const root = new URL('../ui/', import.meta.url);
const json = (res,status,value) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
const equal = (a,b) => Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
async function localToken(directory) {
  const file=join(directory,'.local-token');
  try { return await readToken(); }
  catch(e) {
    if(e.code!=='ENOENT')throw e;
    try { await writeFile(file,randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600}); }
    catch(e) { if(e.code!=='EEXIST')throw e; }
    return readToken();
  }
  async function readToken() {
    const token=(await readFile(file,'utf8')).trim();
    if(!/^[a-f0-9]{64}$/.test(token))throw new Error('本地访问令牌文件格式错误');
    return token;
  }
}
export async function startServer({port=3496,directory,schedule=true}={}) {
  let service,token;
  const server=createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    const actualPort=server.address().port;
    if(![`127.0.0.1:${actualPort}`,`localhost:${actualPort}`].includes(req.headers.host)){json(res,403,{error:'Invalid host'});return;}
    const origin=req.headers.origin;
    if(origin&&origin!=='null'&&!['http://127.0.0.1:'+actualPort,'http://localhost:'+actualPort].includes(origin)){json(res,403,{error:'Invalid origin'});return;}
    // Sandboxed Magpie frames have a null origin. Never make the token-bearing HTML CORS-readable.
    if(origin==='null'&&req.url.startsWith('/api/')){res.setHeader('Access-Control-Allow-Origin','null');res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','content-type,x-ablesci-token');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');}
    if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
    const u=new URL(req.url,'http://127.0.0.1:'+actualPort);
    try {
      if(u.pathname==='/healthz'){json(res,200,{name:NAME,version:VERSION,ready:!!service&&!!token});return;}
      if(!service||!token){json(res,503,{error:'服务正在启动'});return;}
      if(u.pathname==='/'){
        if(req.headers['sec-fetch-site']==='cross-site'&&req.headers['sec-fetch-dest']!=='iframe'){json(res,403,{error:'请在 Magpie 或本机打开'});return;}
        const html=(await readFile(new URL('app.html',root),'utf8')).replace('__LOCAL_TOKEN__',token);
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:"+actualPort+"; object-src 'none'; base-uri 'none'; form-action 'none'"});res.end(html);return;
      }
      if(['/forms.js','/app.js','/features.js','/acquisition.js','/style.css'].includes(u.pathname)){res.writeHead(200,{'Content-Type':u.pathname.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8','Cache-Control':'no-store'});res.end(await readFile(new URL(u.pathname.slice(1),root)));return;}
      if(!equal(String(req.headers['x-ablesci-token']||''),token)){json(res,401,{code:'LOCAL_TOKEN_INVALID',error:'当前页面保留了旧连接。请重新加载页面；若 Magpie 仍保留旧页面，请从系统托盘退出 Magpie 后重新启动。无需重新登录科研通。'});return;}
      if(u.pathname==='/api/state'&&req.method==='GET'){json(res,200,service.snapshot());return;}
      if(u.pathname==='/api/file'&&req.method==='GET'){
        const t=u.searchParams.has('searchId')?service.supplement(u.searchParams.get('searchId')):service.task(u.searchParams.get('taskId'));const f=t.files.find(f=>f.id===u.searchParams.get('fileId'));if(!f?.path)throw new Error('文件尚未下载');const st=await stat(f.path);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':st.size,'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,'Cache-Control':'no-store'});createReadStream(f.path).pipe(res);return;
      }
      if(u.pathname==='/api/call'&&req.method==='POST'){
        let length=0;const chunks=[];for await(const chunk of req){length+=chunk.length;if(length>65536)throw new Error('请求内容过大');chunks.push(chunk);}
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(typeof body.action!=='string'||!body.args||typeof body.args!=='object'||Array.isArray(body.args))throw new Error('请求格式错误');
        json(res,200,await service.call(body.action,body.args));return;
      }
      json(res,404,{error:'Not found'});
    }catch(e){if(!res.headersSent)json(res,400,{error:e.message});else res.destroy();}
  });
  for(let i=0;;i++){
    try {
      await new Promise((ok,no)=>{const onErr=e=>{server.off('listening',onOk);no(e);};const onOk=()=>{server.off('error',onErr);ok();};server.once('error',onErr);server.once('listening',onOk);server.listen(port,'127.0.0.1');});
      break;
    } catch(e) {
      if(e.code!=='EADDRINUSE')throw e;
      const r=await fetch(`http://127.0.0.1:${port}/healthz`,{signal:AbortSignal.timeout(1500)}).catch(()=>null);
      const h=await r?.json().catch(()=>null);
      if(h?.name===NAME&&h.version===VERSION)return {port,reused:true};
      if(h||i>=5)throw new Error(`端口 ${port} 被其他服务占用，请更改插件 port 设置`);
      await new Promise(ok=>setTimeout(ok,150));
    }
  }
  try{service=await new Service(directory).init({schedule});token=await localToken(service.store.directory);}catch(e){service?.close();server.close();throw e;}
  server.on('close',()=>service.close());
  return {port:server.address().port,server,service,token,close:async()=>{service.close();server.closeAllConnections();await new Promise(ok=>server.close(ok));}};
}
export async function localCall(port,action,args={}) {
  const base=`http://127.0.0.1:${port}`;
  const html=await (await fetch(base,{signal:AbortSignal.timeout(2000)})).text();
  const token=html.match(/name="local-token" content="([a-f0-9]+)"/)?.[1];if(!token)throw new Error('科研通本地服务未就绪');
  const r=await fetch(base+'/api/call',{method:'POST',headers:{'content-type':'application/json','x-ablesci-token':token},body:JSON.stringify({action,args}),signal:AbortSignal.timeout(48000)});
  const data=await r.json();if(!r.ok)throw new Error(data.error||'本地操作失败');return data;
}
