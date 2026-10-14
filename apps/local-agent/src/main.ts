import path from 'node:path';
import os from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {PrivateStore} from './private-store.ts';
import {createOperations} from './operations.ts';
import {connectAgent} from './connection.ts';
const store=new PrivateStore(process.env.CWM_AGENT_ROOT||path.join(os.homedir(),'.code-workspace-manager','local-agent'),process.env.CWM_PARENT||os.homedir());
const server=process.env.CWM_SERVER_URL||store.state.server;
if(!server)throw new Error('请设置 CWM_SERVER_URL 为统一网站地址');
const parsed=new URL(server);if(parsed.protocol!=='https:'&&!(parsed.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)))throw new Error('远程共享服务必须使用 HTTPS');
async function post(route:string,body:unknown){const r=await fetch(new URL(route,server),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});if(!r.ok)throw new Error('配对请求失败：HTTP '+r.status);return r.json() as Promise<any>;}
let secret=store.state.server===server&&!process.argv.includes('--pair')?store.secret():'';
if(!secret){
  const pairing=await post('/api/devices/pair/start',{name:os.hostname(),platform:process.platform});
  console.log('请登录 '+server+'，在“设备与私有设置”中填写配对码：'+pairing.code+'（5分钟内有效）');
  let paired:any;
  for(let count=0;count<150;count++){await sleep(2000);paired=await post('/api/devices/pair/poll',{code:pairing.code,claim:pairing.claim});if(paired.token)break;}
  if(!paired?.token)throw new Error('配对已超时，请重新启动助手');
  store.bindAccount(paired.ownerId);store.setSecret(paired.token);store.state.deviceId=paired.deviceId;store.state.server=server;store.save();secret=paired.token;
}
const operations=await createOperations(store);
const connection=connectAgent({server,token:secret,execute:operations.execute,onStatus:status=>console.log('本地助手：'+status)});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{await connection.close();await operations.close();process.exit(0);});
