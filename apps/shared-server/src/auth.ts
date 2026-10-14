import session from '@fastify/session';
import websocket from '@fastify/websocket';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkbenchDatabase } from '../../local-server/src/database.ts';
import { digest, token, passwordHash, passwordMatches, SqliteSessionStore } from './store.ts';
import { DeviceBridge } from './bridge.ts';
export type SharedUser = {id:string;username:string;role:'admin'|'member'};
export const currentUser = (request:FastifyRequest) => (request as any).sharedUser as SharedUser;
export async function registerSharedAuth(app:FastifyInstance, db:WorkbenchDatabase, bridge:DeviceBridge, options:{origin:string;allowedOrigins?:string[];sessionSecret:string;adminUsername?:string;adminPassword?:string}) {
  const trustedOrigins=new Set([options.origin,...(options.allowedOrigins||[])].map(value=>{
    const url=new URL(value.trim());
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('网站来源必须是完整的 HTTP(S) 地址，不含路径、查询或凭证');
    if(options.origin.startsWith('https:')&&url.protocol!=='https:')throw new Error('HTTPS 网站的附加来源也必须使用 HTTPS');
    return url.origin;
  }));
  const corsMethods=['GET','HEAD','POST','PATCH','DELETE','OPTIONS'];
  const corsHeaders=['content-type','x-cwm-device','accept'];
  if (!db.prepare('SELECT id FROM shared_users LIMIT 1').get()) {
    if(!options.adminPassword || options.adminPassword.length<12) throw new Error('首次启动共享服务需要 CWM_ADMIN_PASSWORD（至少12个字符）');
    db.prepare('INSERT INTO shared_users VALUES(?,?,?,?,?)').run(randomUUID(),options.adminUsername||'admin',await passwordHash(options.adminPassword),'admin',new Date().toISOString());
  }
  await app.register(session,{secret:options.sessionSecret,cookieName:'cwm_shared_session',cookie:{secure:options.origin.startsWith('https:'),sameSite:'strict',maxAge:7*86400000,path:'/'},saveUninitialized:false,store:new SqliteSessionStore(db)});
  await app.register(websocket,{options:{maxPayload:4*1024*1024}});
  const attempts = new Map<string,{count:number;until:number}>();
  app.addHook('onRequest',async(request,reply)=>{
    if(!request.url.startsWith('/api/'))return;
    reply.header('Cache-Control','no-store');
    const route=request.url.split('?')[0];
    const origin=request.headers.origin;
    const trusted=Boolean(origin&&trustedOrigins.has(origin));
    if(origin&&!trusted)return reply.code(403).send({error:'请求来源不受信任'});
    if(trusted){reply.header('Access-Control-Allow-Origin',origin);reply.header('Access-Control-Allow-Credentials','true');reply.header('Vary','Origin');}
    if(request.method==='OPTIONS'){
      const method=request.headers['access-control-request-method'];
      const headers=(request.headers['access-control-request-headers']||'').split(',').map(header=>header.trim().toLowerCase()).filter(Boolean);
      if(!trusted||!method||!corsMethods.includes(method)||headers.some(header=>!corsHeaders.includes(header)))return reply.code(403).send({error:'跨域预检请求不受信任'});
      return reply.header('Access-Control-Allow-Methods',corsMethods.join(', ')).header('Access-Control-Allow-Headers',corsHeaders.join(', ')).header('Access-Control-Max-Age','600').code(204).send();
    }
    if(!['GET','HEAD'].includes(request.method) && !trusted && !['/api/devices/pair/start','/api/devices/pair/poll'].includes(route)) return reply.code(403).send({error:'请从统一网站发起操作'});
    const publicPaths=['/api/health','/api/auth/login','/api/auth/join','/api/devices/pair/start','/api/devices/pair/poll','/api/devices/connect'];
    if(publicPaths.includes(route)) {
      if(!['GET','HEAD'].includes(request.method)) {
        const key=request.ip+':'+route; const entry=attempts.get(key); const value=entry && entry.until>Date.now()?entry:{count:0,until:Date.now()+60000};
        if(++value.count> (route.endsWith('/poll')?65:10))return reply.code(429).send({error:'请求过于频繁，请稍后重试'});
        if(attempts.size>10000) for(const [k,v] of attempts)if(v.until<Date.now())attempts.delete(k);
        attempts.set(key,value);
      }
      return;
    }
    const id=(request.session as any).userId;
    const user=id?db.prepare('SELECT id,username,role FROM shared_users WHERE id=?').get(id):undefined;
    if(!user)return reply.code(401).send({error:'请登录共享工作台',code:'LOGIN_REQUIRED'});
    (request as any).sharedUser=user;
  });
  app.post('/api/auth/login',async(request,reply)=>{
    const body=request.body as any;
    if(typeof body?.username!=='string'||typeof body?.password!=='string'||body.password.length>1024)return reply.code(400).send({error:'账号或密码格式无效'});
    const row=db.prepare('SELECT * FROM shared_users WHERE username=?').get(body.username) as any;
    // Hash a dummy password as well so unknown users do not skip the expensive check.
    const stored=row?.password_hash || (db.prepare('SELECT password_hash FROM shared_users LIMIT 1').get() as any).password_hash;
    const matches=await passwordMatches(body.password,stored);
    if(!row||!matches)return reply.code(401).send({error:'账号或密码错误'});
    await request.session.regenerate(); (request.session as any).userId=row.id; return {id:row.id,username:row.username,role:row.role,defaultDeviceId:bridge.defaultDevice(row.id)||''};
  });
  app.get('/api/auth/me',async request=>({...currentUser(request),defaultDeviceId:bridge.defaultDevice(currentUser(request).id)||''}));
  app.post('/api/auth/logout',async request=>{await request.session.destroy();return {ok:true};});
  app.post('/api/auth/invites',async(request,reply)=>{
    if(currentUser(request).role!=='admin')return reply.code(403).send({error:'仅管理员可邀请账号'});
    const code=token();db.prepare('INSERT INTO shared_invites VALUES(?,?,NULL)').run(digest(code),Date.now()+86400000);return {code,expiresInHours:24};
  });
  app.post('/api/auth/join',async(request,reply)=>{
    const body=request.body as any;
    if(!/^[A-Za-z0-9._-]{3,64}$/.test(body?.username||'')||typeof body?.password!=='string'||body.password.length<12||body.password.length>1024||typeof body?.code!=='string')return reply.code(400).send({error:'账号需3–64个字符，密码至少12个字符，并填写有效邀请码'});
    const hash=await passwordHash(body.password);
    try {const user=db.transaction(()=>{
      if(!db.prepare('UPDATE shared_invites SET used_at=? WHERE hash=? AND used_at IS NULL AND expires>?').run(new Date().toISOString(),digest(body.code),Date.now()).changes)throw new Error('邀请码无效或已使用');
      const id=randomUUID();db.prepare('INSERT INTO shared_users VALUES(?,?,?,?,?)').run(id,body.username,hash,'member',new Date().toISOString());return {id,username:body.username,role:'member'};
    })();await request.session.regenerate();(request.session as any).userId=user.id;return user;}
    catch{return reply.code(409).send({error:'邀请码无效、已使用，或账号已存在'});}
  });
  app.post('/api/devices/pair/start',async(request,reply)=>{
    const body=request.body as any;
    if(typeof body?.name!=='string'||!body.name.trim()||body.name.length>80||!['darwin','win32','linux'].includes(body?.platform))return reply.code(400).send({error:'设备描述无效'});
    const code=token().slice(0,16),claim=token(),id=randomUUID();
    db.prepare('DELETE FROM shared_pairings WHERE expires<?').run(Date.now());
    db.prepare('INSERT INTO shared_pairings VALUES(?,?,?,?,?,?,NULL)').run(digest(code),Date.now()+5*60000,id,body.name.trim(),body.platform,digest(claim));
    return {code,claim,deviceId:id,expiresInSeconds:300};
  });
  app.post('/api/devices/pair/claim',async(request,reply)=>{
    const code=(request.body as any)?.code;if(typeof code!=='string')return reply.code(400).send({error:'请输入助手显示的配对码'});
    const result=db.prepare('UPDATE shared_pairings SET owner_id=? WHERE hash=? AND expires>? AND owner_id IS NULL').run(currentUser(request).id,digest(code.trim()),Date.now());
    return result.changes?{claimed:true}:reply.code(409).send({error:'配对码已使用或过期'});
  });
  app.post('/api/devices/pair/poll',async(request,reply)=>{
    const body=request.body as any;if(typeof body?.code!=='string'||typeof body?.claim!=='string')return reply.code(400).send({error:'配对请求无效'});
    return db.transaction(()=>{
      const row=db.prepare('SELECT * FROM shared_pairings WHERE hash=? AND claim_hash=? AND expires>?').get(digest(body.code),digest(body.claim),Date.now()) as any;
      if(!row)return reply.code(410).send({error:'配对已过期或完成'});
      if(!row.owner_id)return {waiting:true};
      const secret=token();db.prepare('INSERT INTO shared_devices VALUES(?,?,?,?,?,NULL)').run(row.device_id,row.owner_id,row.name,row.platform,digest(secret));
      db.prepare('DELETE FROM shared_pairings WHERE hash=?').run(digest(body.code));return {deviceId:row.device_id,ownerId:row.owner_id,token:secret};
    })();
  });
  app.get('/api/devices',async request=>(db.prepare('SELECT id,name,platform FROM shared_devices WHERE owner_id=? AND revoked_at IS NULL').all(currentUser(request).id) as any[]).map(row=>({...row,online:bridge.online(row.id)})));
  app.delete('/api/devices/:id',async(request,reply)=>{
    const id=(request.params as any).id;
    if(!db.prepare('UPDATE shared_devices SET revoked_at=? WHERE id=? AND owner_id=? AND revoked_at IS NULL').run(new Date().toISOString(),id,currentUser(request).id).changes)return reply.code(404).send({error:'设备不存在'});
    bridge.revoke(id);return {revoked:true};
  });
  app.get('/api/devices/connect',{websocket:true},socket=>bridge.connect(socket));
  app.addHook('onClose',async()=>bridge.close());
}
