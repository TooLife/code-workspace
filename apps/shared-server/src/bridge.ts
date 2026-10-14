import { randomUUID } from 'node:crypto';
import type { WorkbenchDatabase } from '../../local-server/src/database.ts';
import { digest } from './store.ts';

type Socket = { send(value: string): void; close(code?:number): void; on(event:string, callback:(...args:any[])=>void):void };
type Pending = { deviceId: string; resolve:(value:unknown)=>void; reject:(error:Error)=>void; timer:ReturnType<typeof setTimeout> };
export class DeviceBridge {
  private local = new Map<string,(operation:string,input:any)=>Promise<any>>();
  private localIdle = new Map<string,()=>Promise<unknown>>();
  attachLocal(id:string,execute:(operation:string,input:any)=>Promise<any>) {
    let tail:Promise<unknown>=Promise.resolve();
    this.local.set(id,(operation,input)=>{
      if(['workspace.describe','client.capabilities','sessions.list','job.get','version.audit.progress','commits.list'].includes(operation))return execute(operation,input);
      const result=tail.then(()=>execute(operation,input));tail=result.catch(()=>undefined);return result;
    });
    this.localIdle.set(id,()=>tail);
  }
  defaultDevice(ownerId:string){const rows=this.db.prepare("SELECT id FROM shared_devices WHERE owner_id=? AND revoked_at IS NULL").all(ownerId) as {id:string}[];return rows.find(row=>this.local.has(row.id))?.id||(rows.length===1?rows[0].id:undefined);}
  private sockets = new Map<string, Socket>();
  private pending = new Map<string, Pending>();
  constructor(private db: WorkbenchDatabase) {}
  online(id: string) {return this.local.has(id)||this.sockets.has(id);}
  connect(socket: Socket) {
    let deviceId = '',lastSeen=Date.now();
    const heartbeat=setInterval(()=>{if(Date.now()-lastSeen>60000)socket.close(1001);},15000);heartbeat.unref();
    const timeout = setTimeout(()=>socket.close(1008),10000);
    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(String(raw));lastSeen=Date.now();
        if (!deviceId) {
          if (message.type !== 'authenticate' || typeof message.token !== 'string') return socket.close(1008);
          const device = this.db.prepare('SELECT id FROM shared_devices WHERE token_hash=? AND revoked_at IS NULL').get(digest(message.token)) as {id:string}|undefined;
          if (!device) return socket.close(1008);
          deviceId = device.id; clearTimeout(timeout);
          this.sockets.get(deviceId)?.close(1000);
          this.sockets.set(deviceId,socket); socket.send(JSON.stringify({type:'ready',deviceId})); return;
        }
        if(message.type === 'heartbeat') return socket.send(JSON.stringify({type:'heartbeat'}));
        const pending = this.pending.get(message.id);
        if (!pending || pending.deviceId !== deviceId || this.sockets.get(deviceId) !== socket) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if(message.error) pending.reject(new Error(String(message.error))); else pending.resolve(message.result);
      } catch {socket.close(1008);}
    });
    socket.on('close',()=>{clearInterval(heartbeat);clearTimeout(timeout); if(this.sockets.get(deviceId)===socket) {this.sockets.delete(deviceId); this.rejectPending(deviceId);} });
    socket.on('error',()=>socket.close());
  }
  private rejectPending(id:string) {for(const [key,p] of this.pending) if(p.deviceId===id) {clearTimeout(p.timer);this.pending.delete(key);p.reject(new Error('本地助手已离线；正在执行的操作不会自动重放，请检查本机结果'));}}
  revoke(id:string) {this.local.delete(id);this.sockets.get(id)?.close(1008);this.sockets.delete(id);this.rejectPending(id);}
  async call(ownerId:string, deviceId:string, operation:string, input:unknown, timeoutMs=30000):Promise<any> {
    const owned = this.db.prepare('SELECT id FROM shared_devices WHERE id=? AND owner_id=? AND revoked_at IS NULL').get(deviceId,ownerId);
    if (!owned) throw new Error('设备不属于当前账号或已撤销');
    const local=this.local.get(deviceId);if(local)return local(operation,input);
    const socket = this.sockets.get(deviceId);
    if (!socket) throw new Error('本地助手离线，请启动助手或选择在线设备');
    const id = randomUUID();
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>{this.pending.delete(id);reject(new Error('本机操作等待超时，未自动重试；请检查助手中的执行结果'));},timeoutMs);
      this.pending.set(id,{deviceId,resolve,reject,timer});
      try {socket.send(JSON.stringify({type:'request',id,operation,input}));} catch {clearTimeout(timer);this.pending.delete(id);reject(new Error('本地助手连接已断开'));}
    });
  }
  async close() {for(const id of new Set([...this.sockets.keys(),...this.local.keys()])) this.revoke(id);await Promise.all([...this.localIdle.values()].map(idle=>idle()));this.localIdle.clear();}
}
