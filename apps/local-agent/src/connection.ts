export function connectAgent(options:{server:string;token:string;execute:(operation:string,input:any)=>Promise<any>;onStatus?:(status:string)=>void}) {
  let socket:WebSocket|undefined,timer:ReturnType<typeof setTimeout>|undefined,heartbeat:ReturnType<typeof setInterval>|undefined,stopped=false,tail=Promise.resolve();
  const replies=new Map<string,unknown>();const executing=new Set<string>();
  function connect(){
    if(stopped)return;
    const url=new URL('/api/devices/connect',options.server);url.protocol=url.protocol==='https:'?'wss:':'ws:';socket=new WebSocket(url);
    const current=socket;
    current.addEventListener('open',()=>current.send(JSON.stringify({type:'authenticate',token:options.token})));
    current.addEventListener('message',event=>{
      let m:any;try{m=JSON.parse(String(event.data));}catch{return current.close();}
      if(m.type==='ready'){options.onStatus?.('已连接');clearInterval(heartbeat);heartbeat=setInterval(()=>{if(current.readyState===WebSocket.OPEN)current.send(JSON.stringify({type:'heartbeat'}));},15000);return;}
      if(m.type!=='request'||typeof m.id!=='string'||typeof m.operation!=='string')return;
      const send=(result:unknown)=>{if(current.readyState===WebSocket.OPEN)current.send(JSON.stringify(result));};
      if(replies.has(m.id))return send(replies.get(m.id));if(executing.has(m.id))return;executing.add(m.id);
      const execute=async()=>{
        let result:unknown;
        try{result={id:m.id,result:await options.execute(m.operation,m.input)};}catch(error){result={id:m.id,error:error instanceof Error?error.message:'本机执行失败'};}
        replies.set(m.id,result);executing.delete(m.id);if(replies.size>1000)replies.delete(replies.keys().next().value!);send(result);
      };
      if(["workspace.describe","sessions.list","job.get","version.audit.progress","commits.list"].includes(m.operation))void execute();else tail=tail.then(execute);
    });
    current.addEventListener('error',()=>current.close());
    current.addEventListener('close',event=>{clearInterval(heartbeat);options.onStatus?.(event.code===1008?'设备凭证已失效，请重新配对':'连接断开');if(event.code!==1008&&!stopped)timer=setTimeout(connect,5000);});
  }
  connect();return {close:async()=>{stopped=true;clearTimeout(timer);clearInterval(heartbeat);socket?.close();await tail;}};
}
