// Existing single-project protocol regression harness. The shipped CLI's
// workspace startup/selection is exercised by dev-workspace and packed browser.
import {startDevServer} from '../../dist/dev/server.js';
const args=process.argv.slice(2), projectPath=args[1],index=args.indexOf('--port');
try{
 const server=await startDevServer({projectPath,open:false,...(index>=0?{port:Number(args[index+1])}:{})});
 process.once('SIGINT',()=>void server.close());process.once('SIGTERM',()=>void server.close());
 console.log(JSON.stringify({ok:true,url:server.browserUrl,projectPath,pid:process.pid}));
}catch(error){console.log(JSON.stringify({ok:false,error:{code:error.code??'ERROR',message:error.message}}));process.exitCode=1;}
