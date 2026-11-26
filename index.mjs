import { startServer, localCall } from './lib/server.mjs';

let started,inflight,reclaim;
async function ensureServer(port,extra={}){
  const cur=await started?.catch(()=>null);
  if(cur&&!cur.reused&&cur.server?.listening)return cur;
  if(inflight)return inflight;
  inflight=startServer({port,...extra}).then(res=>{started=Promise.resolve(res);return res;}).finally(()=>{inflight=null;});
  const res=await inflight;
  if(!res.reused&&reclaim){clearInterval(reclaim);reclaim=null;}
  else if(res.reused&&!reclaim){
    let tries=0;
    reclaim=setInterval(async()=>{
      if(++tries>60){clearInterval(reclaim);reclaim=null;return;}
      const s=await ensureServer(port,extra).catch(()=>null);
      if(s&&!s.reused&&reclaim){clearInterval(reclaim);reclaim=null;}
    },2000);
    reclaim.unref?.();
  }
  return res;
}
const str=(description)=>({type:'string',description});
const bool=(description)=>({type:'boolean',description});
const num=(description)=>({type:'integer',description});
const task={taskId:str('本地文献任务 ID')};
const account={accountId:str('本地账号 ID；省略使用默认账号')};
const urgent={autoUrgent:bool('超时无文件自动紧急置顶'),urgentAfterMinutes:num('发布后等待分钟数'),urgentHours:num('置顶小时数 1–48'),urgentBidPoints:num('竞价积分，0 跟随页面最低值'),maxUrgentPoints:num('置顶总费用上限，包含补足悬赏、竞价与时长')};
export default {
  id:'magpie-ablesci',
  server:async(_input,options={})=>{
    const port=Number(options.port)||3496;
    await ensureServer(port);
    const defs={
      overview:['列出本机科研通账号、文献任务、默认习惯与最近操作；绝不返回 Cookie。日常检索论文与阅读可直接联网访问的开源全文无需调用本组工具。','state',{}],
      login:['添加或重新登录科研通账号。微信方式返回二维码，可展示给用户扫码；密码方式请让用户打开本地页面填写。','login_start',{...account,method:{type:'string',enum:['wechat','password']},label:str('账号别名')}],
      login_status:['用户扫码后查询登录状态并保存到本机。','login_poll',{sessionId:str('登录会话 ID')}],
      account_settings:['修改本地账号别名、启用状态或自动签到开关。','account_update',{...account,label:str('别名'),enabled:bool('启用账号'),autoSign:bool('每日按默认时间签到')}],
      preferences:['读取或更新默认习惯；只有用户要求长期更改时才传 patch。speed 为 normal 普通、free_first 高速优先但不允许扣分、paid_allowed 允许每文件首次高速扣2分；账号积分≥500免费高速。','settings',{...account,reset:bool('清除该账号覆盖，恢复全局设置'),patch:{type:'object',description:'支持 defaultAccountId,kind,note,remark,maxPoints,autoPublish,autoDownload,speed(normal/free_first/paid_allowed),acceptance(manual/after_download/after_verified),allowMessages,signTime,pollSeconds,monitorHours,downloadDirectory,proxy,autoUrgent,urgentAfterMinutes,urgentHours,urgentBidPoints,maxUrgentPoints,fulltextSources(openalex/unpaywall/europepmc/scihub 有序数组),fulltextFallback,unpaywallEmail,openalexApiKey,scihubMirrors(HTTPS根地址数组)；连接设置为全局，overview不返回已保存API key'}}],
      request_paper:['需要直接向科研通求助闭源论文正文或补充材料时使用（跳过仓储稿与 Sci-Hub 尝试；闭源正文自动获取用 acquire_paper，普通联网可直接查看的开源内容请直接联网读取）。查询并预检积分，复用已有任务；默认 autoPublish 开启才自动发布。返回操作 ID，使用 operation_status 等待。','query',{...account,keyword:str('DOI、PMID、标题'),kind:{type:'string',enum:['article','supplement']},note:str('公开文献说明'),remark:str('求助备注'),point:num('期望悬赏积分，受默认上限约束')}],
      acquire_paper:['仅在目标论文闭源（受付费墙限制、普通联网只能看到摘要或无法直接读取全文）时使用；平时检索论文及阅读 arXiv、PMC、开放期刊等开源全文请直接用普通联网工具，不要调用本工具。调用后先复用本地全文，再按默认顺序尝试仓储开放稿（OpenAlex、Unpaywall、Europe PMC）与 Sci-Hub；仍未取得则按设置转科研通求助。公开来源不需要科研通账号。返回操作ID，用 operation_status 等待；ready 才是已有文件，使用 read_paper(taskId,fileId) 阅读。科研通发布仍遵守 autoPublish 和 maxPoints。','acquire',{...account,keyword:str('DOI、PMID或完整标题'),sources:{type:'array',items:{type:'string',enum:['openalex','unpaywall','europepmc','scihub']},description:'单次来源顺序，省略用默认习惯'},fallback:bool('单次是否转科研通，省略用默认习惯'),note:str('需要求助时公开的文献说明'),remark:str('需要求助时的备注')}],
      publish:['发布已预检的求助，遵守本地积分上限；不确定发布不会重复提交。','publish',{...task,title:str('可选修正标题'),note:str('文献说明'),remark:str('求助备注')}],
      refresh:['刷新求助状态和留言，自动下载遵循本地默认设置。','refresh',task],
      sync:['读取此账号在科研通上的求助记录到本机。','sync',account],
      download:['使用任务所属账号 Cookie 下载文件，已有文件复用。≥500积分免费高速；低于500时 paid_allowed 允许每文件首次高速扣2分，同文件重复不再扣分；free_first 只允许免费。','download',{...task,fileId:str('应助文件 ID'),speed:{type:'string',enum:['normal','free_first','paid_allowed']}}],
      read_paper:['按页读取本插件已下载的论文 PDF，返回真实正文、页码和本机路径；扫描件会标识 needsOCR。一次至多 20 页。','read',{...task,fileId:str('文件 ID'),startPage:num('起始页，默认 1'),endPage:num('结束页，默认起始页加 4')}],
      accept:['采纳当前任务文件。用户直接要求采纳可 confirm=true；自动操作遵循默认采纳规则。','accept',{...task,fileId:str('文件 ID'),confirm:bool('用户明确要求本次采纳'),note:str('采纳说明')}],
      message:['在此求助留言或回复。仅在用户明确要求，或 allowMessages 已开启时发送。发送结果不明不得重复。','message',{...task,content:str('留言正文'),replyId:str('回复的留言 ID；省略为新留言'),confirm:bool('用户明确要求本次发送')}],
      sign:['为指定账号立即签到，返回操作 ID。','sign',account],
      point_statistics:['读取本地已获取的科研通积分统计：收入、支出、净增、按日趋势、分类及30条一页的流水。complete=false表示所选范围尚未完整获取，不能当作完整统计。','points',{...account,from:str('起始日期 YYYY-MM-DD，北京时间；默认近30天'),to:str('结束日期 YYYY-MM-DD，默认今天'),page:num('本地明细页码，默认1')}],
      point_sync:['从指定账号科研通积分明细读取所选日期范围到本机，返回操作ID；不签到、不扣分。完成后调用 point_statistics。','points_sync',{...account,from:str('起始日期 YYYY-MM-DD，默认近30天'),to:str('结束日期 YYYY-MM-DD，默认今天')}],
      supplement_search:['直接从出版社查找 Elsevier 补充材料，无需科研通账号。支持DOI、PII、ScienceDirect链接或完整标题，返回操作ID；用 operation_status 获取 search.id 和文件列表。uncertain不代表文件存在；查找无果可按用户意愿转科研通求助。','supplement_search',{keyword:str('DOI、PII、原文链接或完整标题'),maximum:num('最大附件编号1–100，默认11'),extensions:{type:'array',items:{type:'string'},description:'可选格式，如 pdf,docx,xlsx,zip；默认常见15种'}}],
      supplement_download:['将查找结果中已确认的补充材料下载到本机；无需科研通账号或积分。省略fileIds下载全部已确认文件，已有本地文件复用。返回操作ID。','supplement_download',{searchId:str('补充材料查找记录ID'),fileIds:{type:'array',items:{type:'string'},description:'文件ID列表，例如1.pdf、2.docx'}}],
      supplement_read:['读取已下载的补充材料PDF；其他格式返回本机路径供对应工具读取。','read',{searchId:str('补充材料查找记录ID'),fileId:str('文件ID'),startPage:num('起始页，默认1'),endPage:num('结束页，默认起始页加4')}],
      urgent_quote:['读取当前求助紧急置顶页面的完整报价，不提交置顶。先 task_settings 设置等待时间、时长和竞价。','urgent_quote',task],
      urgent:['立即紧急置顶，需用户明确要求 confirm=true；仍无文件才执行，遵守总积分上限，已提交或结果不明不会重复。','urgent',{...task,confirm:bool('用户明确要求本次紧急置顶')}],
      task_settings:['暂停/恢复本机检查，设置此任务下载与采纳方式；核对 PDF 身份后可记 verified 和依据，按设置采纳。','task_update',{...task,monitor:bool('后台检查'),autoDownload:bool('自动下载'),speed:{type:'string',enum:['normal','free_first','paid_allowed']},acceptance:{type:'string',enum:['manual','after_download','after_verified']},fileId:str('已核对文件'),verified:bool('正文身份核对结果'),verificationNote:str('DOI/标题等核对依据'),assistId:str('手动核实后的科研通编号')}],
      operation_status:['查询耗时操作结果。queued/running 时稍后再查；unknown 必须先核实，不重复提交。','job',{jobId:str('操作 ID')}],
    };
    Object.assign(defs.task_settings[2],urgent);
    const required={login_status:['sessionId'],account_settings:['accountId'],request_paper:['keyword'],publish:['taskId'],refresh:['taskId'],download:['taskId','fileId'],read_paper:['taskId','fileId'],accept:['taskId','fileId'],message:['taskId','content'],task_settings:['taskId'],urgent_quote:['taskId'],urgent:['taskId'],operation_status:['jobId'],supplement_search:['keyword'],supplement_download:['searchId'],supplement_read:['searchId','fileId']};
    required.acquire_paper=['keyword'];
    return {tool:Object.fromEntries(Object.entries(defs).map(([name,[description,action,properties]])=>[name,{description,args:{type:'object',properties,required:required[name]||[],additionalProperties:false},execute:async(args)=>{await ensureServer(port);const result=await localCall(port,action,args);return name==='login'?{...result,loginPage:`http://127.0.0.1:${port}/#accounts`}:result;}}]))};
  }
};
