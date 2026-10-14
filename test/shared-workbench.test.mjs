import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {buildSharedServer} from '../apps/shared-server/src/server.ts';
import {connectAgent} from '../apps/local-agent/src/connection.ts';
import {PrivateStore} from '../apps/local-agent/src/private-store.ts';
import {createOperations} from '../apps/local-agent/src/operations.ts';
import {openDatabase} from '../apps/local-server/src/database.ts';
import {importStandalone} from '../apps/shared-server/src/import.ts';
import {agentStoragePaths} from '../apps/local-server/src/agent-sessions.ts';
import {terminalInvocation} from '../apps/local-agent/src/platform.ts';
import {windowsInvocation,uriInvocation} from '../packages/runtime/src/platform.ts';
const projectRoot=path.resolve('.'),origin='http://localhost:46322';
async function fixture(t,options={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-shared-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const app=await buildSharedServer({dataRoot:root,projectRoot,origin,sessionSecret:'test-only-signing-secret-long-enough-123456789',adminPassword:'test-admin-password-1234',...options});t.after(()=>app.close());return {app,root};}
function client(app,cookie=''){return async(method,url,body,device)=>{
  const response=await app.inject({method,url,headers:{origin,cookie,...(device?{'x-cwm-device':device}:{})},payload:body});
  return {status:response.statusCode,data:response.body?JSON.parse(response.body):null,cookie:response.cookies.map(c=>c.name+'='+c.value).join('; ')};
};}
async function login(app){const r=await client(app)('POST','/api/auth/login',{username:'admin',password:'test-admin-password-1234'});assert.equal(r.status,200);return client(app,r.cookie);}
async function pair(app,owner,name='Mac'){const p=await client(app)('POST','/api/devices/pair/start',{name,platform:'darwin'});assert.equal(p.status,200);assert.equal((await owner('POST','/api/devices/pair/claim',{code:p.data.code})).status,200);const r=await client(app)('POST','/api/devices/pair/poll',{code:p.data.code,claim:p.data.claim});assert.equal(r.status,200);return r.data;}

test('workspace directory stays on the selected device and is not stored by the website',async t=>{
  const {app,root}=await fixture(t);const owner=await login(app),route='/api/settings/directory';
  const absent='C:\\Users\\Windows User\\不存在的 Workspace';
  assert.equal((await owner('GET',route)).status,409);
  assert.equal((await owner('PATCH',route,{parentFolder:absent})).status,409);
  for(const parentFolder of ['', 'relative/path', 'C:\\bad\u0000path',42])assert.equal((await owner('PATCH',route,{parentFolder})).status,400);
  const macFolder=path.join(root,'mac'),winFolder=path.join(root,'win'),moved=path.join(root,'moved');
  fs.mkdirSync(macFolder);fs.mkdirSync(winFolder);fs.mkdirSync(moved);
  const mac=await pair(app,owner,'Mac'),windows=await pair(app,owner,'Windows');
  const macStore=new PrivateStore(path.join(root,'mac-private'),macFolder),winStore=new PrivateStore(path.join(root,'win-private'),winFolder);
  const macOps=await createOperations(macStore),winOps=await createOperations(winStore);t.after(()=>Promise.all([macOps.close(),winOps.close()]));
  await app.listen({host:'127.0.0.1',port:0});
  const port=app.server.address().port,server='http://127.0.0.1:'+port;
  const macAgent=connectAgent({server,token:mac.token,onStatus:()=>{},execute:macOps.execute});
  const winAgent=connectAgent({server,token:windows.token,onStatus:()=>{},execute:winOps.execute});
  t.after(()=>Promise.all([macAgent.close(),winAgent.close()]));
  for(let i=0;i<50&&(await owner('GET','/api/devices')).data.filter(d=>d.online).length<2;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal((await owner('GET',route,undefined,mac.deviceId)).data.parentFolder,macFolder);
  assert.equal((await owner('GET',route,undefined,windows.deviceId)).data.parentFolder,winFolder);
  assert.equal((await owner('PATCH',route,{parentFolder:moved},mac.deviceId)).status,200);
  assert.equal(macStore.state.parentFolder,moved);assert.equal(winStore.state.parentFolder,winFolder);
  assert.equal((await owner('PATCH',route,{parentFolder:absent},mac.deviceId)).status,409);
  assert.equal(macStore.state.parentFolder,moved);
  assert.equal((await client(app)('GET',route)).status,401);
  const database=fs.readFileSync(path.join(root,'.workbench','workbench.sqlite'));
  assert.equal(database.includes(Buffer.from(absent)),false);assert.equal(database.includes(Buffer.from(moved)),false);
  await app.close();
  const restored=await buildSharedServer({dataRoot:root,projectRoot,origin,sessionSecret:'test-only-signing-secret-long-enough-123456789'});t.after(()=>restored.close());
  const again=await login(restored);
  assert.equal((await again('GET',route)).status,409);
  assert.equal(macStore.state.parentFolder,moved);
});

test('shared directory picker runs on the owned device and preserves cancellation and errors',async t=>{
  const {app,root}=await fixture(t);const owner=await login(app),device=await pair(app,owner);
  const parent=path.join(root,'local'),selected=path.join(root,'selected');fs.mkdirSync(parent);fs.mkdirSync(selected);
  const store=new PrivateStore(path.join(root,'private'),parent);
  let selection=selected,calls=0;
  const ops=await createOperations(store,{pickDirectory:async initial=>{assert.equal(initial,parent);calls++;if(selection instanceof Error)throw selection;return selection;}});t.after(()=>ops.close());
  await app.listen({host:'127.0.0.1',port:0});
  const helper=connectAgent({server:'http://127.0.0.1:'+app.server.address().port,token:device.token,onStatus:()=>{},execute:ops.execute});t.after(()=>helper.close());
  for(let i=0;i<50;i++){if((await owner('GET','/api/devices')).data[0].online)break;await new Promise(r=>setTimeout(r,10));}
  const pick=()=>owner('POST','/api/dialogs/select-directory',{initialPath:parent},device.deviceId);
  const success=await pick();assert.equal(success.status,200);assert.equal(success.data.path,selected);assert.equal(store.state.parentFolder,parent);
  selection=null;assert.equal((await pick()).status,204);
  const invalid=await owner('POST','/api/dialogs/select-directory',{initialPath:'relative/path'},device.deviceId);assert.equal(invalid.status,400);assert.equal(calls,2);
  selection=path.join(root,'missing');assert.equal((await pick()).status,502);
  selection=new Error('系统目录选择器不可用');const unavailable=await pick();assert.equal(unavailable.status,501);assert.equal(unavailable.data.code,'DIRECTORY_PICKER_UNAVAILABLE');
  const invite=(await owner('POST','/api/auth/invites',{})).data.code;
  const joined=await client(app)('POST','/api/auth/join',{username:'picker-guest',password:'guest-password-1234',code:invite});
  assert.equal((await client(app,joined.cookie)('POST','/api/dialogs/select-directory',{initialPath:parent},device.deviceId)).status,409);assert.equal(calls,4);
  assert.equal((await owner('PATCH','/api/settings',{parentFolder:selected},device.deviceId)).status,200);assert.equal(store.state.parentFolder,selected);
  helper.close();
  for(let i=0;i<50;i++){if(!(await owner('GET','/api/devices')).data[0].online)break;await new Promise(r=>setTimeout(r,10));}
  assert.equal((await pick()).status,409);assert.equal(calls,4);
});

test('shared trusted website origins allow LAN login, writes and constrained CORS',async t=>{
  const lan='http://192.168.1.50:46321',local='http://127.0.0.1:46321';
  const {app}=await fixture(t,{allowedOrigins:[lan,local]});
  const preflight=await app.inject({method:'OPTIONS',url:'/api/repositories',headers:{origin:lan,'access-control-request-method':'POST','access-control-request-headers':'Content-Type, X-Cwm-Device'}});
  assert.equal(preflight.statusCode,204);
  assert.equal(preflight.headers['access-control-allow-origin'],lan);
  assert.equal(preflight.headers['access-control-allow-credentials'],'true');
  assert.match(preflight.headers.vary,/Origin/i);
  assert.match(preflight.headers['access-control-allow-headers'],/x-cwm-device/i);
  assert.equal(preflight.body,'');
  for(const website of [origin,lan,local]){
    const signed=await app.inject({method:'POST',url:'/api/auth/login',headers:{origin:website},payload:{username:'admin',password:'test-admin-password-1234'}});
    assert.equal(signed.statusCode,200);
    assert.equal(signed.headers['access-control-allow-origin'],website);
    assert.match(signed.headers['set-cookie'],/SameSite=Strict/i);
    const cookie=signed.cookies.map(value=>value.name+'='+value.value).join('; ');
    const saved=await app.inject({method:'POST',url:'/api/repositories',headers:{origin:website,cookie},payload:{alias:'lan-'+[origin,lan,local].indexOf(website),remoteUrl:'https://git.example/team/lan.git'}});
    assert.equal(saved.statusCode,201);
    const listed=await app.inject({method:'GET',url:'/api/repositories',headers:{origin:website,cookie}});
    assert.equal(listed.statusCode,200);
    assert(listed.json().some(repository=>repository.id===saved.json().id));
    const foreign=await app.inject({method:'POST',url:'/api/auth/logout',headers:{origin:'https://untrusted.example',cookie},payload:{}});
    assert.equal(foreign.statusCode,403);
    assert.equal(foreign.headers['access-control-allow-origin'],undefined);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/logout',headers:{cookie},payload:{}})).statusCode,403);
  }
  for(const headers of [
    {origin:'https://untrusted.example','access-control-request-method':'POST'},
    {origin:'null','access-control-request-method':'POST'},
    {origin:lan,'access-control-request-method':'TRACE'},
    {origin:lan,'access-control-request-method':'POST','access-control-request-headers':'X-Untrusted-Header'},
  ])assert.equal((await app.inject({method:'OPTIONS',url:'/api/repositories',headers})).statusCode,403);
});


test('shared auth, ownership, device-specific local state and private relay',async t=>{
  const {app}=await fixture(t);const anonymous=client(app);assert.equal((await anonymous('GET','/api/workspaces')).status,401);assert.equal((await anonymous('POST','/api/session',{})).status,401);
  const admin=await login(app);const invite=(await admin('POST','/api/auth/invites',{})).data.code;
  const joined=await anonymous('POST','/api/auth/join',{username:'member',password:'member-password-1234',code:invite});assert.equal(joined.status,200);const member=client(app,joined.cookie);
  assert.equal((await anonymous('POST','/api/auth/join',{username:'second',password:'member-password-1234',code:invite})).status,409);
  assert.equal((await member('POST','/api/auth/invites',{})).status,403);
  const foreign=await app.inject({method:'POST',url:'/api/auth/login',headers:{origin:'https://evil.example'},payload:{username:'admin',password:'test-admin-password-1234'}});assert.equal(foreign.statusCode,403);
  const repo=await admin('POST','/api/repositories',{alias:'service',remoteUrl:'https://git.example/team/service.git',commitCompareBranch:'production',reviewEnabled:true});assert.equal(repo.status,201);
  assert.equal((await admin('POST','/api/repositories',{alias:'private',path:'/private/user',remoteUrl:'https://git.example/x.git'})).status,400);
  const created=await admin('POST','/api/workspaces',{slug:'shared-one',description:'Shared spec',repositories:[{repositoryId:repo.data.id,branch:'feature',mode:'worktree'}]});assert.equal(created.status,202);
  await app.workbench.contexts.current().queue.whenIdle();
  const listed=await member('GET','/api/workspaces');assert.equal(listed.data.length,1);const id=listed.data[0].id;assert.equal(listed.data[0].kind,'virtual');assert.equal(listed.data[0].filePath,'');
  const device=await pair(app,admin);assert.equal((await member('GET','/api/devices')).data.length,0);assert.equal((await member('GET','/api/settings',undefined,device.deviceId)).status,409);
  await app.listen({host:'127.0.0.1',port:0});
  let mounted=false;const operations=[];
  const helper=connectAgent({server:'http://127.0.0.1:'+app.server.address().port,token:device.token,onStatus:()=>{},execute:async(operation,input)=>{operations.push(operation);if(operation==='workspace.mount'){mounted=true;return {kind:'local'};}if(operation==='workspace.describe')return mounted?{[id]:{kind:'local',filePath:'/private/admin/ws.code-workspace',repositories:[{alias:'service',folderPath:'/private/admin/service',pathExists:true}]}}:{};if(operation==='sessions.list')return {linked:true,sessions:[{id:'owned',tool:'codex',title:'private prompt',status:'processing'}]};if(operation==='private.settings')return {status:200,body:{parentFolder:'/private/admin'}};if(operation==='workspace.unmount'){mounted=false;return {unmounted:true};}throw new Error('Unexpected op');}});t.after(()=>helper.close());
  await new Promise((resolve,reject)=>{const started=Date.now();const poll=async()=>{const devices=await admin('GET','/api/devices');if(devices.data[0]?.online)return resolve();if(Date.now()-started>3000)return reject(new Error('assistant did not connect'));setTimeout(poll,20);};void poll();});
  assert.equal((await admin('POST','/api/workspaces/'+id+'/mount',{},device.deviceId)).status,200);
  const second=await pair(app,admin,'Second computer');assert.equal((await admin('GET','/api/workspaces/'+id,undefined,second.deviceId)).data.kind,'virtual');
  const mine=await admin('GET','/api/workspaces/'+id,undefined,device.deviceId);assert.equal(mine.data.kind,'local');assert.match(mine.data.filePath,/private\/admin/);
  const other=await member('GET','/api/workspaces/'+id,undefined,device.deviceId);assert.equal(other.data.kind,'virtual');assert.equal(other.data.filePath,'');assert(!JSON.stringify(other.data).includes('/private/admin'));
  assert.equal((await admin('GET','/api/workspaces/'+id+'/agent-sessions',undefined,device.deviceId)).data.sessions[0].status,'processing');
  assert.equal((await member('GET','/api/workspaces/'+id+'/agent-sessions',undefined,device.deviceId)).status,409);
  await helper.close();await new Promise(resolve=>setTimeout(resolve,30));
  const offline=await admin('GET','/api/workspaces/'+id,undefined,device.deviceId);assert.equal(offline.data.kind,'local');assert.equal(offline.data.deviceOnline,false);assert.equal(offline.data.filePath,'');
  assert.equal((await admin('GET','/api/settings',undefined,device.deviceId)).status,409);
  assert.equal((await admin('DELETE','/api/devices/'+device.deviceId)).status,200);
  assert.equal((await admin('GET','/api/workspaces/'+id,undefined,device.deviceId)).data.kind,'virtual');
  const db=app.workbench.contexts.current().db;assert.equal(db.prepare('SELECT kind FROM workspaces WHERE id=?').get(id).kind,'virtual');assert.equal(db.prepare('SELECT canonical_path FROM repositories').get().canonical_path,'');
});

async function saleorderWorkspace(admin){
  const first=await admin('POST','/api/repositories',{alias:'erp-report-ms',remoteUrl:'https://git.example/team/erp-report-ms.git',commitCompareBranch:'production'});
  const second=await admin('POST','/api/repositories',{alias:'erp-mtorder-ms',remoteUrl:'https://git.example/team/erp-mtorder-ms.git',commitCompareBranch:'production'});
  assert.equal(first.status,201);assert.equal(second.status,201);
  const created=await admin('POST','/api/workspaces',{slug:'fix-saleorder',description:'修复销售订单',repositories:[{repositoryId:first.data.id,branch:'tzj_prod_fix',mode:'worktree'}]});
  assert.equal(created.status,202);
  return {first:first.data,second:second.data};
}
test('adding a shared workspace mount requires the current device before changing registration',async t=>{
  const {app,root}=await fixture(t);const admin=await login(app);
  const {first,second}=await saleorderWorkspace(admin);await app.workbench.contexts.current().queue.whenIdle();
  const id=(await admin('GET','/api/workspaces')).data[0].id;
  const saved=await admin('PUT','/api/workspaces/'+id+'/repositories',{slug:'fix-saleorder',description:'修复销售订单',repositories:[{repositoryId:first.id,branch:'tzj_prod_fix',mode:'worktree'},{repositoryId:second.id,branch:'production',mode:'checkout'}]});
  assert.equal(saved.status,409);
  const db=app.workbench.contexts.current().db;
  assert.deepEqual(db.prepare('SELECT mount_alias FROM workspace_repositories WHERE workspace_id=? ORDER BY sort_order').all(id),[{mount_alias:'erp-report-ms'}]);
  assert.equal(fs.existsSync(path.join(root,'cw-fix-saleorder')),false);
});

test('saving a shared workspace mount updates registration only after the device creates the checkout',async t=>{
  const {app,root}=await fixture(t);const admin=await login(app),device=await pair(app,admin);
  const seen=[];
  await app.listen({host:'127.0.0.1',port:0});
  const helper=connectAgent({server:'http://127.0.0.1:'+app.server.address().port,token:device.token,onStatus:()=>{},execute:async(operation,input)=>{seen.push(operation);if(operation==='workspace.describe')return {};if(operation==='workspace.update'){assert.equal(input.workspace.repositories[1].alias,'erp-mtorder-ms');assert.equal(input.workspace.repositories[1].mode,'checkout');assert.equal(input.workspace.repositories[1].branch,'production');assert.equal(input.workspace.repositories[1].remoteUrl,'https://git.example/team/erp-mtorder-ms.git');return {kind:'local'};}throw new Error(operation);}});t.after(()=>helper.close());
  for(let i=0;i<50&&!(await admin('GET','/api/devices')).data[0].online;i++)await new Promise(r=>setTimeout(r,10));
  const {first,second}=await saleorderWorkspace(admin);await app.workbench.contexts.current().queue.whenIdle();
  const id=(await admin('GET','/api/workspaces')).data[0].id;
  const body={slug:'fix-saleorder',description:'修复销售订单',repositories:[{repositoryId:first.id,branch:'tzj_prod_fix',mode:'worktree'},{repositoryId:second.id,branch:'production',mode:'checkout'}]};
  const saved=await admin('PUT','/api/workspaces/'+id+'/repositories',body,device.deviceId);
  assert.equal(saved.status,202,JSON.stringify(saved.data));await app.workbench.contexts.current().queue.whenIdle();
  const db=app.workbench.contexts.current().db;
  assert.equal(app.workbench.contexts.current().queue.get(saved.data.jobId).state,'succeeded');
  assert.ok(seen.includes('workspace.update'));
  const mounts=db.prepare('SELECT mount_alias,branch,mode,folder_path FROM workspace_repositories WHERE workspace_id=? ORDER BY sort_order').all(id);
  assert.deepEqual(mounts,[{mount_alias:'erp-report-ms',branch:'tzj_prod_fix',mode:'worktree',folder_path:''},{mount_alias:'erp-mtorder-ms',branch:'production',mode:'checkout',folder_path:''}]);
  assert.equal(db.prepare('SELECT kind FROM workspaces WHERE id=?').get(id).kind,'virtual');
  assert.equal(db.prepare('SELECT state FROM shared_bindings WHERE workspace_id=?').get(id).state,'local');
  assert.equal(fs.existsSync(path.join(root,'cw-fix-saleorder')),false);
  helper.close();
  for(let i=0;i<50&&(await admin('GET','/api/devices')).data[0].online;i++)await new Promise(r=>setTimeout(r,10));
  const rejected=await admin('PUT','/api/workspaces/'+id+'/repositories',body,device.deviceId);
  assert.equal(rejected.status,409);
});

test('updating a mounted workspace checks out the added repository on that device',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-update-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim();
  function source(name){const dir=path.join(root,name);fs.mkdirSync(dir);git(dir,'init','-b','production');git(dir,'config','user.email','test@example.com');git(dir,'config','user.name','Test');fs.writeFileSync(path.join(dir,'README'),name+'\n');git(dir,'add','.');git(dir,'commit','-m','initial');return dir;}
  const report=source('report'),order=source('order');
  const store=new PrivateStore(path.join(root,'private'),root),ops=await createOperations(store);t.after(()=>ops.close());
  const workspace={id:'stable-shared-id',slug:'fix-saleorder',description:'修复销售订单',repositories:[{repositoryId:'report',alias:'erp-report-ms',remoteUrl:report,branch:'production',mode:'worktree'}]};
  assert.equal((await ops.execute('workspace.mount',{workspace})).kind,'local');
  const file=store.state.bindings['stable-shared-id'].filePath;
  const added={...workspace,repositories:[...workspace.repositories,{repositoryId:'order',alias:'erp-mtorder-ms',remoteUrl:order,branch:'production',mode:'checkout'}]};
  const result=await ops.execute('workspace.update',{workspace:added});
  assert.equal(result.kind,'local');
  const checkout=path.join(path.dirname(file),'erp-mtorder-ms');
  assert.equal(git(checkout,'branch','--show-current'),'production');
  assert.equal(result.repositories.find(repo=>repo.alias==='erp-mtorder-ms').pathExists,true);
  const document=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(document.settings['codeWorkspace.sharedId'],'stable-shared-id');
  assert.deepEqual(document.folders.map(folder=>folder.name),['erp-report-ms','erp-mtorder-ms']);
  assert.equal(fs.existsSync(path.join(path.dirname(file),'erp-report-ms')),true);
});

test('helper associates existing workspace and unmounts without deleting files',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-helper-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const folder=path.join(root,'service');fs.mkdirSync(folder);const file=path.join(root,'old.code-workspace');fs.writeFileSync(file,JSON.stringify({folders:[{name:'service',path:'service'}],settings:{'codeWorkspace.repos':[{alias:'service',branch:'feature',from_mode:'checkout'}]}}));
  const store=new PrivateStore(path.join(root,'private'),root),ops=await createOperations(store);t.after(()=>ops.close());
  const result=await ops.execute('workspace.mount',{workspace:{id:'stable-shared-id',slug:'old',repositories:[{alias:'service',branch:'feature'}]},workspaceFile:file});assert.equal(result.kind,'local');assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).settings['codeWorkspace.sharedId'],'stable-shared-id');
  await ops.execute('workspace.unmount',{workspaceId:'stable-shared-id'});assert.deepEqual(ops.describe(),{});assert(fs.existsSync(file));assert(fs.existsSync(folder));
  assert.equal((await ops.execute('private.settings',{route:'/settings',method:'PATCH',body:{parentFolder:root,tools:{vscode:'code'}}})).status,200);
  await assert.rejects(ops.execute('ide.open',{workspaceId:'stable-shared-id',ide:'vscode'}),/未挂载/);
});

test('portable import preserves IDs and strips private paths, credentials and logs',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-import-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const src=openDatabase(path.join(root,'source')),dst=openDatabase(path.join(root,'target'));t.after(()=>{src.close();dst.close();});
  src.prepare("INSERT INTO repositories(id,alias,canonical_path,source_hash,updated_at) VALUES('r','service','/private/source','x','now')").run();src.prepare("INSERT INTO requirements VALUES('q','#1','Business','', 'now','now')").run();src.prepare("INSERT INTO workspaces(id,slug,workspace_file,mtime,snapshot_json,updated_at,requirement_id) VALUES('w','one','/private/one.code-workspace',1,'{}','now','q')").run();src.prepare("INSERT INTO workspace_repositories VALUES('w','r','service','/private/mount','feature','','checkout',1,0)").run();
  src.exec("CREATE TABLE application_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL)");src.prepare('INSERT INTO application_settings VALUES(?,?,?)').run('ai',JSON.stringify({apiKey:'do-not-upload'}),'now');
  assert.equal(importStandalone(src.name,dst,true).dryRun,true);assert.equal(dst.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n,0);importStandalone(src.name,dst);assert.equal(dst.prepare('SELECT kind FROM workspaces').get().kind,'virtual');assert.equal(dst.prepare('SELECT folder_path FROM workspace_repositories').get().folder_path,'');assert.equal(dst.prepare('SELECT canonical_path FROM repositories').get().canonical_path,'');assert.equal(importStandalone(src.name,dst).alreadyImported,true);assert.equal(src.prepare('SELECT canonical_path FROM repositories').get().canonical_path,'/private/source');
});

test('OS path and launch adapters preserve Windows and Linux paths literally',()=>{
  const win=agentStoragePaths('C:\\Users\\A','win32',{APPDATA:'D:\\Roaming',CODEX_HOME:'D:\\Codex'});assert.equal(win.cursorUser,'D:\\Roaming\\Cursor\\User');assert.equal(win.codexSessions,'D:\\Codex\\sessions');
  const linux=agentStoragePaths('/home/a','linux',{XDG_CONFIG_HOME:'/config',XDG_DATA_HOME:'/data'});assert.equal(linux.cursorUser,'/config/Cursor/User');assert.equal(linux.openCodeDatabase,'/data/opencode/opencode.db');
  const invocation=terminalInvocation('win32',"C:\\work\\a'b;$(touch x)","C:\\tool\\a'b.cmd");const script=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');assert(script.includes("a''b;$(touch x)"));assert.equal(invocation.command,'powershell.exe');
  assert.deepEqual(uriInvocation('codex://threads/id','linux'),{command:'xdg-open',args:['codex://threads/id']});assert(Buffer.from(windowsInvocation('code.cmd',["C:\\a'b"]).args.at(-1),'base64').toString('utf16le').includes("C:\\a''b"));
});

test('native helper audit keeps local logs private and exports a portable report',async t=>{
  const {execFileSync}=await import('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-device-audit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'git');fs.mkdirSync(source);const git=(...args)=>execFileSync('git',['-C',source,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-b','production');git('config','user.name','Test');git('config','user.email','test@example.invalid');fs.writeFileSync(path.join(source,'a.txt'),'base\n');git('add','.');git('commit','-m','base');git('checkout','-b','feature');fs.appendFileSync(path.join(source,'a.txt'),'feature\n');git('commit','-am','feature');git('branch','staging');
  const store=new PrivateStore(path.join(root,'device'),root),ops=await createOperations(store);t.after(()=>ops.close());
  const data={version:{id:'v',name:'V1.0.0',notes_md:'',created_at:'now',updated_at:'now',release_date:null,archived_at:null,published_at:null,schedule_order:0},requirements:[{id:'q',key:'#1',title:'Test',content_md:'',created_at:'now',updated_at:'now'}],links:[{version_id:'v',requirement_id:'q',sort_order:0}],mounts:[{requirement_id:'q',repository_id:'r',branch:'feature',from_ref:'',mode:'worktree'}],repositories:[{id:'r',alias:'service',subpath:'',remote_url:source,review_enabled:1,commit_compare_branch:'production'}]};
  const {jobId}=await ops.execute('version.audit.start',{data,body:{}});let job;
  for(let i=0;i<200;i++){job=await ops.execute('job.get',{id:jobId});if(['succeeded','failed'].includes(job.state))break;await new Promise(r=>setTimeout(r,25));}
  assert.equal(job.state,'succeeded',job.error);const report=await ops.execute('version.audit.report',{runId:job.result.runId});assert.equal(report.result,'PASS');assert.equal(report.snapshot.workspaceFile,'');assert(!JSON.stringify(report).includes(root));assert.equal(report.snapshot.results[0].branches[0].name,'feature');
  const preview=await ops.execute('private.report',{route:'/audit-reports/'+report.id+'/notification-preview',method:'GET',data,report:{id:report.id,version_id:report.versionId,result:report.result,created_at:report.createdAt,report_md:report.reportMd,snapshot_json:JSON.stringify(report.snapshot)}});assert.equal(preview.status,409);assert.match(preview.body.error,/Webhook/);
  const notifications=await ops.execute('private.settings',{route:'/settings/notifications',method:'GET'});assert.equal(notifications.body.review.configured,false);
});

test('changing paired account separates local settings and bindings',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-account-private-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const store=new PrivateStore(root,root);
  const a='00000000-0000-0000-0000-000000000001',b='00000000-0000-0000-0000-000000000002';store.bindAccount(a);store.state.bindings={secretWorkspace:{filePath:'/private/a'}};store.state.tools={vscode:'/private/a/tool'};store.save();store.bindAccount(b);store.save();assert.deepEqual(store.state.bindings,{});assert.deepEqual(store.state.tools,{});assert.equal(store.state.ownerId,b);assert.throws(()=>store.bindAccount('../other'),/标识无效/);
  const operations=await createOperations(store);t.after(()=>operations.close());const settings=await operations.execute('private.settings',{route:'/settings/ai',method:'GET'});assert.equal(settings.body.hasApiKey,false);assert(settings.status===200);
});


test('account sessions survive shared server restart and logout invalidates the cookie',async t=>{
  const {app,root}=await fixture(t);const signed=await client(app)('POST','/api/auth/login',{username:'admin',password:'test-admin-password-1234'});assert.equal(signed.status,200);await app.close();
  const restarted=await buildSharedServer({dataRoot:root,projectRoot,origin,sessionSecret:'test-only-signing-secret-long-enough-123456789'});t.after(()=>restarted.close());const browser=client(restarted,signed.cookie);
  assert.equal((await browser('GET','/api/auth/me')).data.username,'admin');assert.equal((await browser('POST','/api/auth/logout',{})).status,200);assert.equal((await browser('GET','/api/auth/me')).status,401);
});
