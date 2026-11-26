import { startServer } from './lib/server.mjs';
const i=process.argv.indexOf('--port');
const info=await startServer({port:Number(i>=0?process.argv[i+1]:process.env.MAGPIE_ABLESCI_PORT)||3496});
console.log(`科研通本地插件：http://127.0.0.1:${info.port}${info.reused?'（已有服务）':''}`);
