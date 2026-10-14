import { publicVersionInput } from './public-data.ts';
import { releaseSnapshot } from '../../local-server/src/release-integrity.ts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkbenchContextManager } from '../../local-server/src/context.ts';
import { normalizeCommitCompareBranch } from '../../local-server/src/workspace-commits.ts';
import { validateWorkspaceSlug } from '@code-workspace/core';
import { currentUser } from './auth.ts';
import { DeviceBridge } from './bridge.ts';
const remoteValid=(value:unknown)=>{
  if(typeof value!=='string'||/[\s\x00-\x1f\x7f]/.test(value))return false;
  if(/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value)&&!value.includes('::'))return true;
  try {const u=new URL(value);return ['https:','ssh:'].includes(u.protocol)&&Boolean(u.hostname)&&u.pathname.length>1&&!u.password&&!u.search&&!u.hash&&(u.protocol==='ssh:'||!u.username);} catch{return false;}
};
export function registerSharedRoutes(app:FastifyInstance,contexts:WorkbenchContextManager,bridge:DeviceBridge) {
  const db=contexts.current().db;
  const deviceId=(r:FastifyRequest)=>typeof r.headers['x-cwm-device']==='string'?r.headers['x-cwm-device']:bridge.defaultDevice(currentUser(r).id)||'';
  app.get('/api/client-capabilities',async(request,reply)=>{try{return await bridge.call(currentUser(request).id,deviceId(request),'client.capabilities',{});}catch{return reply.send({platform:'',tools:[],agents:[],connected:false});}});
  const spec=(id:string)=>{
    const row=db.prepare('SELECT id,slug,description FROM workspaces WHERE id=?').get(id) as any;
    if(!row)throw new Error('Workspace 不存在');
    return {...row,repositories:db.prepare(`SELECT r.id AS repositoryId,r.alias,r.remote_url AS remoteUrl,r.subpath,r.commit_compare_branch AS commitCompareBranch,wr.branch,wr.from_ref AS fromRef,wr.mode FROM workspace_repositories wr JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id=? ORDER BY sort_order`).all(id)};
  };
  async function publish(job:any,runId:string){
    if(db.prepare('SELECT id FROM audit_runs WHERE id=?').get(runId))return;
    const report=await bridge.call(job.owner_id,job.device_id,'version.audit.report',{runId});
    const snapshot={...report.snapshot,input:JSON.parse(job.public_input_json)};
    db.prepare('INSERT OR IGNORE INTO audit_runs VALUES(?,?,?,?,?,?)').run(report.id,job.version_id,report.result,report.reportMd,JSON.stringify(snapshot),report.createdAt);
  }
  const call=(r:FastifyRequest,operation:string,input:unknown,timeout?:number)=>bridge.call(currentUser(r).id,deviceId(r),operation,input,timeout);
  app.post('/api/workspaces/:id/mount',async(request,reply)=>{
    try {const id=(request.params as any).id;const input=request.body as any;
      const result=await call(request,'workspace.mount',{workspace:spec(id),workspaceFile:input?.workspaceFile||''},240000);
      if(result.kind==='local')db.prepare('INSERT OR REPLACE INTO shared_bindings VALUES(?,?,?)').run(deviceId(request),id,'local');
      return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.delete('/api/workspaces/:id/mount',async(request,reply)=>{
    try {const id=(request.params as any).id;await call(request,'workspace.unmount',{workspaceId:id});db.prepare('DELETE FROM shared_bindings WHERE device_id=? AND workspace_id=?').run(deviceId(request),id);return {unmounted:true};}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  // Explicit allowlist: local filesystem, credentials and jobs never run on the shared host.
  app.addHook('preHandler',async(request,reply)=>{
    const route=request.url.split('?')[0],method=request.method,body=request.body as any;
    if(!route.startsWith('/api/'))return;
    if(route==='/api/health'||route==='/api/client-capabilities'||route.startsWith('/api/auth/')||(route==='/api/devices'||route.startsWith('/api/devices/')))return;
    if(/^\/api\/workspaces\/[^/]+\/mount$/.test(route))return;
    const user=currentUser(request);
    try {
      if(route==='/api/session'||route==='/api/bootstrap')return reply.code(404).send({error:'共享模式使用账号登录'});
      const notification=route.match(/^\/api\/audit-reports\/([^/]+)\/(notification-preview|notify|deliveries)$/);
      if(notification){
        const report=db.prepare('SELECT * FROM audit_runs WHERE id=?').get(notification[1]) as any;if(!report)return reply.code(404).send({error:'报告不存在'});
        const result=await call(request,'private.report',{route:route.slice(4),method,body,report,data:publicVersionInput(db,report.version_id)},30000);return reply.code(result.status).send(result.body);
      }
      const audit=route.match(/^\/api\/versions\/([^/]+)\/(audits|audit-progress)$/);
      if(audit){
        const versionId=audit[1];
        if(audit[2]==='audits'&&method==='POST'){
          const initial=releaseSnapshot(db,versionId);if(!initial.version||initial.version.archived_at)return reply.code(409).send({error:'请选择未归档版本'});
          const result=await call(request,'version.audit.start',{data:publicVersionInput(db,versionId),body:body||{}},30000);
          const id=randomUUID();db.prepare('INSERT INTO shared_device_jobs VALUES(?,?,?,?,?,?,?)').run(id,user.id,deviceId(request),result.jobId,versionId,new Date().toISOString(),JSON.stringify(initial));return reply.code(202).send({jobId:id});
        }
        const job=db.prepare('SELECT * FROM shared_device_jobs WHERE owner_id=? AND device_id=? AND version_id=? ORDER BY created_at DESC LIMIT 1').get(user.id,deviceId(request),versionId) as any;
        if(!job)return reply.send(null);
        const progress=await bridge.call(user.id,job.device_id,'version.audit.progress',{versionId});
        if(progress?.state==='succeeded')await publish(job,progress.runId);
        return reply.send(progress?{...progress,jobId:job.id}:null);
      }
      const jobRoute=route.match(/^\/api\/jobs\/([^/]+)(\/events|\/cancel)?$/);
      if(jobRoute){
        const job=db.prepare('SELECT * FROM shared_device_jobs WHERE id=?').get(jobRoute[1]) as any;
        if(job){
          if(job.owner_id!==user.id)return reply.code(404).send({error:'任务不存在'});
          if(jobRoute[2]==='/cancel')return reply.send(await bridge.call(user.id,job.device_id,'job.cancel',{id:job.local_id}));
          const read=async()=>{const value=await bridge.call(user.id,job.device_id,'job.get',{id:job.local_id});if(value?.state==='succeeded'&&value.result?.runId)await publish(job,value.result.runId);return value?{...value,id:job.id}:null;};
          if(jobRoute[2]==='/events'){
            reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store',Connection:'keep-alive'});
            let stopped=false;request.raw.once('close',()=>{stopped=true;});
            const push=async()=>{if(stopped)return;try{const value=await read();if(stopped)return;reply.raw.write('event: snapshot\ndata: '+JSON.stringify(value)+'\n\n');if(!value||['succeeded','failed','cancelled','interrupted'].includes(value.state)){reply.raw.end();return;}}catch{reply.raw.write('event: error\ndata: '+JSON.stringify({message:'本地助手离线，请恢复连接后重新查看任务'})+'\n\n');reply.raw.end();return;}setTimeout(push,1000).unref();};void push();return;
          }
          return reply.send(await read());
        }
      }
      if(route==='/api/settings/version-numbering'||route.startsWith('/api/release-plans/'))return;
      if(route==='/api/settings/directory'){
        if(method!=='GET'&&method!=='PATCH')return reply.code(405).send({error:'不支持的目录配置操作'});
        const folder=body?.parentFolder;
        if(method==='PATCH'&&(typeof folder!=='string'||!folder.trim()||folder.length>8192||/[\x00-\x1f\x7f]/.test(folder)||!(path.posix.isAbsolute(folder)||path.win32.isAbsolute(folder))))return reply.code(400).send({error:'请输入有效的本地绝对目录路径'});
        const result=await call(request,'private.settings',{route:'/settings',method,body:method==='PATCH'?{parentFolder:folder}:undefined},90000);
        if(result.status>=400)return reply.code(result.status).send(result.body);
        return reply.send({parentFolder:typeof result.body?.parentFolder==='string'?result.body.parentFolder:''});
      }
      if(route==='/api/settings'||route.startsWith('/api/settings/ai')||route.startsWith('/api/settings/notifications')) {
        const result=await call(request,'private.settings',{route:route.slice(4),method,body},90000);return reply.code(result.status).send(result.body);
      }
      const session=route.match(/^\/api\/workspaces\/([^/]+)\/agent-sessions(\/open)?$/);
      if(session){return reply.send(await call(request,session[2]?'sessions.open':'sessions.list',{workspaceId:session[1],...body}));}
      const commits=route.match(/^\/api\/workspaces\/([^/]+)\/repositories\/(\d+)\/commits$/);
      if(commits){const workspace=spec(commits[1]);const index=Number(commits[2]);if(!workspace.repositories[index])return reply.code(404).send({error:'挂载不存在'});
        const q=request.query as any;return reply.send(await call(request,'commits.list',{workspaceId:commits[1],alias:(workspace.repositories[index] as any).alias,compareBranch:(workspace.repositories[index] as any).commitCompareBranch,offset:Number(q.offset||0),refresh:q.refresh==='true'}));}
      if(route==='/api/launches')return reply.send(await call(request,'ide.open',body));
      if(route==='/api/dialogs/select-directory'&&method==='POST'){
        const result=await call(request,'directory.select',body||{},150000);return reply.code(result.status).send(result.body);
      }
      if(route==='/api/reindex')return reply.send({ok:true});
      if(route==='/api/repositories'&&method==='POST'||/^\/api\/repositories\/[^/]+$/.test(route)&&method==='PATCH') {
        const id=method==='POST'?randomUUID():route.split('/').at(-1)!;
        const old=db.prepare('SELECT * FROM repositories WHERE id=?').get(id) as any;
        if(method==='PATCH'&&!old)return reply.code(404).send({error:'仓库不存在'});
        const alias=old?.alias||body?.alias,remote=body?.remoteUrl??old?.remote_url,branch=normalizeCommitCompareBranch(body?.commitCompareBranch??old?.commit_compare_branch);
        if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(alias||'')||!remoteValid(remote)||!branch||body?.reviewEnabled!==undefined&&typeof body.reviewEnabled!=='boolean'||typeof(body?.subpath??'')!=='string'||String(body?.subpath||'').split(/[\\/]/).includes('..')||/^(?:[\\/]|[A-Za-z]:)/.test(body?.subpath||''))return reply.code(400).send({error:'请输入有效名称、HTTPS/SSH远程地址、相对子目录和对比分支'});
        if(body?.path)return reply.code(400).send({error:'本地路径属于设备，请在私有设置中配置'});
        try {db.prepare(`INSERT INTO repositories(id,alias,canonical_path,subpath,source_hash,remote_url,review_enabled,commit_compare_branch,updated_at) VALUES(?,?,'',?,'shared',?,?,?,?) ON CONFLICT(id) DO UPDATE SET subpath=excluded.subpath,remote_url=excluded.remote_url,review_enabled=excluded.review_enabled,commit_compare_branch=excluded.commit_compare_branch,updated_at=excluded.updated_at`).run(id,alias,body?.subpath??old?.subpath??'',remote,body?.reviewEnabled===undefined?(old?.review_enabled??1):Number(body.reviewEnabled),branch,new Date().toISOString());}
        catch{return reply.code(409).send({error:'仓库名称已存在'});}
        return reply.code(method==='POST'?201:200).send(db.prepare('SELECT id,alias,canonical_path AS path,subpath,remote_url AS remoteUrl,review_enabled AS reviewEnabled,commit_compare_branch AS commitCompareBranch FROM repositories WHERE id=?').get(id));
      }
      const creation=route==='/api/workspaces'&&method==='POST'||/^\/api\/requirements\/[^/]+\/workspace$/.test(route)&&method==='POST';
      if(creation) {
        const requirementId=route.startsWith('/api/requirements/')?route.split('/')[3]:body?.requirementId;
        if(requirementId&&!db.prepare('SELECT id FROM requirements WHERE id=?').get(requirementId))return reply.code(404).send({error:'需求不存在'});
        if(requirementId&&db.prepare('SELECT id FROM archived_requirements WHERE id=?').get(requirementId))return reply.code(409).send({error:'已归档需求不能创建 Workspace'});
        if(body?.materialize)return reply.code(409).send({error:'请在 Workspace 页面点击挂载到本机'});
        const slug=body?.slug;
        if(typeof slug!=='string'||!validateWorkspaceSlug(slug)||!Array.isArray(body?.repositories)||!body.repositories.length||body.repositories.length>100||new Set(body.repositories.map((r:any)=>r?.repositoryId)).size!==body.repositories.length)return reply.code(400).send({error:'Workspace名称或仓库清单无效'});
        if(db.prepare('SELECT id FROM workspaces WHERE slug=?').get(slug))return reply.code(409).send({error:'Workspace名称已存在'});
        const rows:any[]=[];
        for(const r of body.repositories){const repo=db.prepare('SELECT id,alias FROM repositories WHERE id=?').get(r?.repositoryId) as any;if(!repo||!normalizeCommitCompareBranch(r?.branch)||r.fromRef&&!normalizeCommitCompareBranch(r.fromRef)||!['checkout','worktree'].includes(r.mode||'worktree'))return reply.code(400).send({error:'仓库或分支无效'});rows.push({...r,alias:repo.alias});}
        const id=randomUUID();db.transaction(()=>{
          db.prepare("INSERT INTO workspaces(id,slug,workspace_file,description,mtime,requirement_id,snapshot_json,updated_at,kind) VALUES(?,?,?,?,?,?,?,?,'virtual')").run(id,slug,'shared:'+id,String(body.description||''),Date.now(),requirementId||null,'{}',new Date().toISOString());
          rows.forEach((r,i)=>db.prepare("INSERT INTO workspace_repositories VALUES(?,?,?,'',?,?,?,0,?)").run(id,r.repositoryId,r.alias,r.branch,r.fromRef||'',r.mode||'worktree',i));
        })();
        const jobId=contexts.current().queue.create('workspace.register',{workspaceId:id},async()=>({workspaceId:id}));return reply.code(202).send({jobId});
      }
      if(/^\/api\/(requirements|versions|archives|release-numbering)(?:\/|$)/.test(route)) {
        // AI review and local Git audit require a device executor rather than host execution.
        if(method!=='GET'&&/(audit|review|notify|notifications|ai)/.test(route))return reply.code(409).send({error:'共享模式下请在本机执行审查；共享网站保留已有审查结果'});
        return;
      }
      const workspaceMounts=route.match(/^\/api\/workspaces\/([^/]+)\/repositories$/);
      if(workspaceMounts&&method==='PUT'){
        const id=workspaceMounts[1];
        const row=db.prepare('SELECT kind,slug,description FROM workspaces WHERE id=?').get(id) as {kind:string;slug:string;description:string}|undefined;
        if(!row)return reply.code(404).send({error:'Workspace 不存在'});
        if(row.kind!=='virtual')return reply.code(409).send({error:'本机目录和分支请在当前设备上处理；共享网站只更新虚拟登记'});
        const slug=body?.slug===undefined?row.slug:body.slug;
        if(typeof slug!=='string'||!validateWorkspaceSlug(slug.trim())||(body?.description!==undefined&&typeof body.description!=='string')||!Array.isArray(body?.repositories)||body.repositories.length>100||new Set(body.repositories.map((item:any)=>item?.repositoryId)).size!==body.repositories.length)return reply.code(400).send({error:'Workspace 名称或仓库清单无效'});
        if(db.prepare('SELECT id FROM workspaces WHERE slug=? AND id<>?').get(slug.trim(),id))return reply.code(409).send({error:'Workspace名称已存在'});
        const selected:any[]=[];
        for(const item of body.repositories){
          const branch=typeof item?.branch==='string'?normalizeCommitCompareBranch(item.branch):undefined;
          const fromRef=item?.fromRef?normalizeCommitCompareBranch(item.fromRef):'';
          if(!branch||(item?.fromRef&&!fromRef)||(item?.mode&&!['checkout','worktree'].includes(item.mode)))return reply.code(400).send({error:'仓库或分支无效'});
          const repo=db.prepare('SELECT id,alias,remote_url AS remoteUrl,subpath FROM repositories WHERE id=?').get(item.repositoryId) as any;
          if(!repo||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo.alias))return reply.code(400).send({error:'仓库不存在或名称不适用于本地挂载'});
          selected.push({repositoryId:repo.id,alias:repo.alias,remoteUrl:repo.remoteUrl,subpath:repo.subpath||'',branch,fromRef:fromRef||'',mode:item.mode||'worktree'});
        }
        const device=deviceId(request),owner=user.id;
        if(!device||!bridge.online(device)||!db.prepare('SELECT id FROM shared_devices WHERE id=? AND owner_id=? AND revoked_at IS NULL').get(device,owner))return reply.code(409).send({error:'当前设备未连接，无法在本机创建目录'});
        const workspace={id,slug:slug.trim(),description:body?.description??row.description??'',repositories:selected};
        const jobId=contexts.current().queue.create('workspace.update',{workspaceId:id},async(log)=>{
          log('正在当前设备创建目录并执行 Git');
          const result=await bridge.call(owner,device,'workspace.update',{workspace},240000);
          if((db.prepare('SELECT kind FROM workspaces WHERE id=?').get(id) as {kind:string}|undefined)?.kind!=='virtual')throw new Error('Workspace 状态已变化，请刷新后重试');
          db.transaction(()=>{
            db.prepare('DELETE FROM workspace_repositories WHERE workspace_id=?').run(id);
            selected.forEach((item,index)=>db.prepare("INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, '', ?, ?, ?, 0, ?)").run(id,item.repositoryId,item.alias,item.branch,item.fromRef,item.mode,index));
            db.prepare('UPDATE workspaces SET slug=?, description=?, mtime=?, updated_at=? WHERE id=?').run(workspace.slug,workspace.description,Date.now(),new Date().toISOString(),id);
            if(result?.kind==='local')db.prepare('INSERT OR REPLACE INTO shared_bindings VALUES(?,?,?)').run(device,id,'local');
          })();
          log(result?.kind==='local'?'共享登记已更新，本机目录已创建':'共享登记已更新');
          return {workspaceId:id};
        });
        return reply.code(202).send({jobId});
      }
      if(/^\/api\/workspaces(?:\/[^/]+)?$/.test(route)||/^\/api\/repositories(?:\/[^/]+)?$/.test(route)||/^\/api\/jobs\/[^/]+(?:\/events|\/cancel)?$/.test(route))return;
      return reply.code(404).send({error:'共享模式未开放这个本机操作'});
    } catch(error) {return reply.code(409).send({error:(error as Error).message});}
  });
  app.addHook('onSend',async(request,reply,payload)=>{
    if(!currentUser(request)||reply.statusCode>=400||typeof payload!=='string'||!/^\/api\/(workspaces|requirements|versions|archives)(?:\/|$)/.test(request.url))return payload;
    let value:any;try{value=JSON.parse(payload);}catch{return payload;}
    const owner=currentUser(request).id,selected=deviceId(request);
    const owned=db.prepare('SELECT id FROM shared_devices WHERE id=? AND owner_id=? AND revoked_at IS NULL').get(selected,owner);
    const bindings=new Set(owned?(db.prepare("SELECT workspace_id FROM shared_bindings WHERE device_id=? AND state='local'").all(selected) as any[]).map(r=>r.workspace_id):[]);
    let local:Record<string,any>={};
    if(owned&&bridge.online(selected))try {
      local=await bridge.call(owner,selected,'workspace.describe',{},5000);
      db.transaction(()=>{db.prepare('DELETE FROM shared_bindings WHERE device_id=?').run(selected);for(const [id,row] of Object.entries(local))if((row as any).kind==='local'&&db.prepare('SELECT id FROM workspaces WHERE id=?').get(id)){db.prepare('INSERT INTO shared_bindings VALUES(?,?,?)').run(selected,id,'local');bindings.add(id);} })();
      for(const id of [...bindings])if(local[id]?.kind!=='local')bindings.delete(id);
    }catch{ /* retain last known binding while disconnected */ }
    const visit=(node:any):any=>{
      if(Array.isArray(node))return node.map(visit);
      if(!node||typeof node!=='object')return node;
      const copy=Object.fromEntries(Object.entries(node).map(([k,v])=>[k,visit(v)]));
      if(typeof node.id==='string'&&node.slug&&node.kind){const mounted=bindings.has(node.id);copy.kind=mounted?'local':'virtual';copy.deviceOnline=Boolean(owned&&bridge.online(selected));copy.filePath=mounted?(local[node.id]?.filePath||''):'';
        if(Array.isArray(copy.repositories))copy.repositories=copy.repositories.map((r:any)=>({...r,folderPath:mounted?(local[node.id]?.repositories?.find((m:any)=>m.alias===r.alias)?.folderPath||''):'',pathExists:mounted&&Boolean(local[node.id]?.repositories?.find((m:any)=>m.alias===r.alias)?.pathExists)}));}
      if(Array.isArray(copy.workspaces)){const primary=copy.workspaces.find((w:any)=>w.kind==='local')||copy.workspaces[0];copy.workspaceKind=primary?.kind??null;}
      return copy;
    };
    return JSON.stringify(visit(value));
  });
}
