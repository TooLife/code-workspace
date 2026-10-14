import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { createWorkspace,scanWorkspacePaths,launchIde,openDirectoryPicker } from '@code-workspace/runtime';
import { validateWorkspaceSlug } from '@code-workspace/core';
import { listAgentSessions,openAgentSession,agentSessionTarget } from '../../local-server/src/agent-sessions.ts';
import { ensureRepositorySource } from '../../local-server/src/repository-source.ts';
import { readWorkspaceCommits } from '../../local-server/src/workspace-commits.ts';
import { openDatabase } from '../../local-server/src/database.ts';
import { ensureConfig,getConfig,setConfig,atomicConfigFile } from '../../local-server/src/config-store.ts';
import { JobQueue } from '../../local-server/src/jobs.ts';
import { registerReleaseIntegrity } from '../../local-server/src/release-integrity.ts';
import { publicReport } from '../../shared-server/src/public-data.ts';
import { readableReport } from '../../local-server/src/report-format.ts';
import { registerAiSettings } from '../../local-server/src/ai-settings.ts';
import { registerNotifications } from '../../local-server/src/notifications.ts';
import { PrivateStore } from './private-store.ts';
import type { WorkbenchContextManager } from '../../local-server/src/context.ts';
import {detectClientTools} from './tools.ts';
import { launchPortable } from './platform.ts';
export async function createOperations(store:PrivateStore, options:{pickDirectory?:(initialPath:string)=>Promise<string|null>}={}) {
  const privateApi=Fastify({logger:false});const db=openDatabase(path.join(store.directory,'private',store.state.ownerId||'standalone'));ensureConfig(db);
  db.prepare("UPDATE jobs SET state='interrupted',error='助手在执行期间退出，请核对本机结果后重新发起',finished_at=? WHERE state IN ('pending','running')").run(new Date().toISOString());
  if(!getConfig(db,'ai'))setConfig(db,'ai',{baseUrl:'https://api.openai.com',model:'',apiKeyRef:''});
  if(!getConfig(db,'notifications'))setConfig(db,'notifications',{review:{platform:'wecom',webhookRef:'',secretRef:''},plan:{platform:'wecom',webhookRef:'',secretRef:''}});
  const queue=new JobQueue(db);const privateContext={db,queue,dataDirectory:path.join(store.directory,"accounts",store.state.ownerId||"standalone"),parent:store.state.parentFolder};
  const context={current:()=>privateContext,forWrite:()=>privateContext} as unknown as WorkbenchContextManager;
  registerAiSettings(privateApi,context);registerNotifications(privateApi,context);registerReleaseIntegrity(privateApi,context);await privateApi.ready();
  const describe=()=>Object.fromEntries(Object.entries(store.state.bindings).map(([id,binding])=>{
    const record=scanWorkspacePaths([binding.filePath],0)[0];return [id,record?{...record,id,kind:'local'}:{id,kind:'virtual',filePath:'',repositories:[]}];
  }));
  function local(id:string){const row=describe()[id];if(!row||row.kind!=='local')throw new Error('Workspace 未挂载到当前设备或本机文件已缺失');return row;}
  async function materializeSources(repositories:any[]){
    const prepared=[];
    for(const repo of repositories){
      if(!repo||typeof repo.alias!=='string'||typeof repo.branch!=='string'||!repo.branch.trim()||repo.branch.startsWith('-')||repo.branch.includes('@{')||!['checkout','worktree'].includes(repo.mode||'worktree'))throw new Error('仓库或分支无效');
      const sourcePath=await ensureRepositorySource(store.state.parentFolder,{id:repo.repositoryId,alias:repo.alias,remoteUrl:repo.remoteUrl},()=>{});
      prepared.push({alias:repo.alias,sourcePath,branch:repo.branch.trim(),fromBranch:repo.fromRef||undefined,mode:repo.mode||'worktree',subpath:repo.subpath||undefined});
    }
    return prepared;
  }
  async function updateMounted(workspace:any,file:string){
    const baseline=fs.readFileSync(file,'utf8'),document=JSON.parse(baseline);
    if(!Array.isArray(document.folders))throw new Error('Workspace 文件无法读取');
    const sharedId=document.settings?.['codeWorkspace.sharedId']||workspace.id;
    const repositories=await materializeSources(workspace.repositories||[]);
    const generated=path.join(path.dirname(file),'.cwm-edit-'+randomUUID()+'.json');
    try {
      if(repositories.length)await createWorkspace({parent:store.state.parentFolder,slug:'edit',description:workspace.description,workspaceDirectory:path.dirname(file),outputWorkspace:generated,repositories});
      if(fs.readFileSync(file,'utf8')!==baseline)throw new Error('Workspace 文件已被外部修改，已停止写入');
      const generatedDoc=repositories.length?JSON.parse(fs.readFileSync(generated,'utf8')):{folders:[],settings:{'codeWorkspace.repos':[]}};
      document.folders=generatedDoc.folders;
      document.settings={...document.settings,...generatedDoc.settings,'window.title':workspace.slug+' — ${rootName}','codeWorkspace.sharedId':sharedId,'codeWorkspace.description':workspace.description||''};
      atomicConfigFile(file,document);
    } finally {fs.rmSync(generated,{force:true});}
    return local(workspace.id);
  }
  const scope=(id:string)=>{const row=local(id);return {containerDir:path.dirname(row.filePath),workspaceFile:row.filePath,mountPaths:row.repositories!.map(r=>r.folderPath)};};
  function hydrateVersion(data:any) {
      const {version,requirements,links,mounts,repositories}=data;
      if(!version||!Array.isArray(requirements)||!Array.isArray(repositories)||!Array.isArray(mounts))throw new Error('版本审查输入无效');
      if(db.prepare("SELECT id FROM jobs WHERE state IN ('pending','running') LIMIT 1").get())throw new Error('当前设备已有审查运行中');
      db.transaction(()=>{
        db.prepare('DELETE FROM version_requirements WHERE version_id=?').run(version.id);
        for(const repo of repositories)db.prepare("INSERT INTO repositories(id,alias,canonical_path,subpath,source_hash,updated_at,remote_url,review_enabled,commit_compare_branch) VALUES(?,?,'',?,'device-review',?,?,?,?) ON CONFLICT(id) DO UPDATE SET remote_url=excluded.remote_url,review_enabled=excluded.review_enabled").run(repo.id,repo.alias,repo.subpath||'',new Date().toISOString(),repo.remote_url,repo.review_enabled,repo.commit_compare_branch||'production');
        db.prepare('INSERT INTO versions(id,name,notes_md,created_at,updated_at,release_date,archived_at,published_at,schedule_order) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,release_date=excluded.release_date,archived_at=excluded.archived_at').run(version.id,version.name,version.notes_md,version.created_at,version.updated_at,version.release_date,version.archived_at,version.published_at,version.schedule_order);
        for(const r of requirements){db.prepare('INSERT INTO requirements VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,updated_at=excluded.updated_at').run(r.id,r.key,r.title,r.content_md,r.created_at,r.updated_at);db.prepare('DELETE FROM requirement_repositories WHERE requirement_id=?').run(r.id);db.prepare('DELETE FROM version_requirements WHERE requirement_id=?').run(r.id);}
        for(const link of links)db.prepare('INSERT INTO version_requirements VALUES(?,?,?)').run(link.version_id,link.requirement_id,link.sort_order);
        for(const r of requirements){
          db.prepare('DELETE FROM workspaces WHERE requirement_id=?').run(r.id);
          const id='review-'+version.id+'-'+r.id;
          db.prepare("INSERT INTO workspaces(id,slug,workspace_file,description,mtime,requirement_id,snapshot_json,updated_at,kind) VALUES(?,?,?,'',?,?,?,?,'virtual')").run(id,id,'device-review:'+id,Date.now(),r.id,'{}',new Date().toISOString());
          mounts.filter((m:any)=>m.requirement_id===r.id).forEach((m:any,index:number)=>{
            const repo=repositories.find((r:any)=>r.id===m.repository_id);
            db.prepare("INSERT INTO workspace_repositories VALUES(?,?,?,'',?,?,?,0,?)").run(id,m.repository_id,repo.alias,m.branch,m.from_ref||'',m.mode||'worktree',index);
          });
        }
      })();
    return version;
  }
  return {close:async()=>{queue.seal();await queue.whenIdle();await privateApi.close();db.close();},describe,async execute(operation:string,input:any):Promise<any>{
    if(operation==='workspace.describe')return describe();
    if(operation==='client.capabilities')return detectClientTools(store.state.tools);
    if(operation==='version.audit.start'){
      const version=hydrateVersion(input.data);
      const response=await privateApi.inject({method:'POST',url:'/api/versions/'+encodeURIComponent(version.id)+'/audits',payload:input.body});
      if(response.statusCode>=400)throw new Error(response.json().error);return response.json();
    }
    if(operation==='private.report'){
      const version=hydrateVersion(input.data),report=input.report;
      if(!/^\/audit-reports\/[A-Za-z0-9-]+\/(notification-preview|notify|deliveries)$/.test(input.route)||!['GET','POST'].includes(input.method)||report.version_id!==version.id)throw new Error('报告操作无效');
      db.prepare('INSERT OR IGNORE INTO audit_runs VALUES(?,?,?,?,?,?)').run(report.id,report.version_id,report.result,report.report_md,report.snapshot_json,report.created_at);
      const response=await privateApi.inject({method:input.method,url:'/api'+input.route,payload:input.body});return {status:response.statusCode,body:response.json()};
    }
    if(operation==='job.get')return queue.get(input.id)||null;
    if(operation==='job.cancel')return {cancelled:queue.cancel(input.id)};
    if(operation==='version.audit.progress'){
      const response=await privateApi.inject({method:'GET',url:'/api/versions/'+encodeURIComponent(input.versionId)+'/audit-progress'});return response.json();
    }
    if(operation==='version.audit.report'){
      const run=db.prepare('SELECT * FROM audit_runs WHERE id=?').get(input.runId) as any;if(!run)throw new Error('报告不存在');
      const snapshot=publicReport(JSON.parse(run.snapshot_json));
      return {id:run.id,versionId:run.version_id,result:run.result,createdAt:run.created_at,snapshot,reportMd:readableReport(snapshot,run.result,run.created_at,run.id)};
    }
    if(operation==='workspace.unmount'){delete store.state.bindings[input.workspaceId];store.state.ignoredBindings=[...new Set([...(store.state.ignoredBindings||[]),input.workspaceId])];store.save();return {unmounted:true};}
    if(operation==='workspace.mount'){
      const workspace=input?.workspace;
      if(!workspace||typeof workspace.id!=='string'||!validateWorkspaceSlug(workspace.slug)||!Array.isArray(workspace.repositories))throw new Error('共享 Workspace 描述无效');
      if(store.state.bindings[workspace.id] && describe()[workspace.id]?.kind==='local')return local(workspace.id);
      let file=typeof input.workspaceFile==='string'?input.workspaceFile.trim():'';
      if(file){
        if(!path.isAbsolute(file)||!file.endsWith('.code-workspace'))throw new Error('请填写本机 .code-workspace 文件的绝对路径');
        const existing=scanWorkspacePaths([file],0)[0];if(!existing)throw new Error('本机 Workspace 文件无法读取');
        if(workspace.repositories.length!==existing.repositories.length||workspace.repositories.some((r:any)=>!existing.repositories.some(m=>m.alias===r.alias&&m.branch===r.branch)))throw new Error('本机仓库名称和分支与共享配置不一致，请先核对配置');
        const document=JSON.parse(fs.readFileSync(file,'utf8'));if(document.settings?.['codeWorkspace.sharedId']&&document.settings['codeWorkspace.sharedId']!==workspace.id)throw new Error('这个文件已关联另一个共享 Workspace');
      }else{
        if(fs.existsSync(path.join(store.state.parentFolder,'cw-'+workspace.slug)))throw new Error('目标目录已存在；请填写已有 Workspace 文件路径进行关联');
        const repositories=[];
        for(const repo of workspace.repositories){const sourcePath=await ensureRepositorySource(store.state.parentFolder,{id:repo.repositoryId,alias:repo.alias,remoteUrl:repo.remoteUrl},()=>{});repositories.push({alias:repo.alias,sourcePath,branch:repo.branch,fromBranch:repo.fromRef,mode:repo.mode,subpath:repo.subpath});}
        file=(await createWorkspace({parent:store.state.parentFolder,slug:workspace.slug,description:workspace.description,repositories})).workspace;
      }
      const document=JSON.parse(fs.readFileSync(file,'utf8'));document.settings||={};document.settings['codeWorkspace.sharedId']=workspace.id;
      atomicConfigFile(file,document);
      store.state.ignoredBindings=(store.state.ignoredBindings||[]).filter(id=>id!==workspace.id);
      store.state.bindings[workspace.id]={filePath:file};store.save();return local(workspace.id);
    }
    if(operation==='workspace.update'){
      const workspace=input?.workspace;
      if(!workspace||typeof workspace.id!=='string'||!validateWorkspaceSlug(workspace.slug)||!Array.isArray(workspace.repositories))throw new Error('共享 Workspace 描述无效');
      const current=store.state.bindings[workspace.id]?describe()[workspace.id]:undefined;
      if(!current||current.kind!=='local'){if(!workspace.repositories.length)return {kind:'virtual',filePath:'',repositories:[]};return execute('workspace.mount',{workspace});}
      return updateMounted(workspace,current.filePath);
    }
    if(operation==='sessions.list')return {linked:true,sessions:listAgentSessions(os.homedir(),scope(input.workspaceId)).filter(session=>detectClientTools(store.state.tools).agents.includes(session.tool))};
    if(operation==='sessions.open'){
      const session=listAgentSessions(os.homedir(),scope(input.workspaceId)).find(row=>row.id===input.id&&row.tool===input.tool);if(!session)throw new Error('会话不存在或不属于这个 Workspace');
      const target=agentSessionTarget(session);if(!target)throw new Error('工具没有可用的会话打开方式');await openAgentSession(target);return {opened:true};
    }
    if(operation==='commits.list'){
      const repo=local(input.workspaceId).repositories!.find(r=>r.alias===input.alias);if(!repo)throw new Error('挂载不存在');
      if(!Number.isSafeInteger(input.offset)||input.offset<0)throw new Error('分页无效');return readWorkspaceCommits({folder_path:repo.folderPath,commit_compare_branch:input.compareBranch},input.offset,Boolean(input.refresh));
    }
    if(operation==='ide.open'){
      const row=local(input.workspaceId);const mount=input.mountIndex===undefined?undefined:row.repositories?.[input.mountIndex];
      if(input.mountIndex!==undefined&&!mount?.pathExists)throw new Error('挂载目录不存在');
      const allowed=['vscode','cursor','cursor-agent','idea','codex','claude','opencode','codex-cli','cursor-cli','opencode-cli','claudecode-cli'];if(!allowed.includes(input.ide))throw new Error('工具无效');
      await launchPortable(mount?.folderPath||row.filePath,input.ide,store.state.tools,mount?'directory':'workspace');return {opened:true};
    }
    if(operation==='directory.select'){
      const initialPath=input?.initialPath||store.state.parentFolder;
      if(typeof initialPath!=='string'||!path.isAbsolute(initialPath)||!fs.existsSync(initialPath)||!fs.statSync(initialPath).isDirectory())return {status:400,body:{error:'目录选择器的初始路径必须是已存在的绝对目录'}};
      try {
        const selected=await (options.pickDirectory||openDirectoryPicker)(initialPath);
        if(!selected)return {status:204};
        if(!path.isAbsolute(selected)||!fs.existsSync(selected)||!fs.statSync(selected).isDirectory())return {status:502,body:{error:'系统目录选择器返回了无效路径'}};
        return {status:200,body:{path:path.resolve(selected)}};
      }catch(error){return {status:501,body:{error:(error as Error).message,code:'DIRECTORY_PICKER_UNAVAILABLE'}};}
    }
    if(operation==='private.settings'){
      if(input.route==='/settings'){
        if(input.method==='PATCH'){
          const b=input.body;if(typeof b?.parentFolder!=='string'||!path.isAbsolute(b.parentFolder)||!fs.statSync(b.parentFolder).isDirectory())throw new Error('根目录必须是本机已有绝对目录');
          const tools=b.tools||store.state.tools;
          for(const command of Object.values(tools))if(typeof command!=='string'||command&&!path.isAbsolute(command)&&!/^[A-Za-z0-9._-]+$/.test(command))throw new Error('工具命令无效');
          store.state.parentFolder=path.resolve(b.parentFolder);store.state.tools=tools;store.save();
        }
        const root=store.state.parentFolder;return {status:200,body:{parentFolder:root,activeParent:root,catalogFile:'',workspaceSources:[],tools:{vscode:'',cursor:'',idea:'',claude:'',codex:'',cursorCli:'',opencode:'',...store.state.tools},paths:{workspaces:root,database:db.name,reports:path.join(store.directory,'reports'),backups:path.join(store.directory,'backups')},restartRequired:false}};
      }
      if(!/^\/settings\/(ai(?:\/(models|test))?|notifications(?:\/(review|plan)(?:\/test)?)?)$/.test(input.route)||!['GET','PATCH','POST'].includes(input.method))throw new Error('私有设置操作无效');
      const response=await privateApi.inject({method:input.method,url:'/api'+input.route,payload:input.body});return {status:response.statusCode,body:response.json()};
    }
    throw new Error('不支持的本机操作');
  }};
}
