import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openDatabase} from '../apps/local-server/src/database.ts';
import {ensureConfig,setConfig} from '../apps/local-server/src/config-store.ts';
import {importStandalone} from '../apps/shared-server/src/import.ts';
import {buildSharedServer} from '../apps/shared-server/src/server.ts';
import {findCommand} from '../apps/local-agent/src/tools.ts';
const origin='http://localhost:46322';

test('installed local runtime automatically associates only its owner and remembers unmounts',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-automatic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const local=path.join(root,'local');fs.mkdirSync(local);const folder=path.join(local,'cw-sample');fs.mkdirSync(folder);const mount=path.join(folder,'repo');fs.mkdirSync(mount);
  const file=path.join(folder,'cw-sample.code-workspace');const original=JSON.stringify({folders:[{name:'repo',path:'repo'}],settings:{'codeWorkspace.repos':[{alias:'repo',branch:'feature',from_mode:'worktree'}]}});fs.writeFileSync(file,original);
  const src=openDatabase(path.join(local,'.workbench'));ensureConfig(src);setConfig(src,'workbench',{parentFolder:local,tools:{vscode:'code'},workspaceSources:[]});setConfig(src,'ai',{baseUrl:'https://private-gateway.example',model:'private-model',apiKeyRef:''});
  src.prepare("INSERT INTO repositories(id,alias,canonical_path,source_hash,remote_url,updated_at) VALUES('r','repo',?,'test','https://git.example/repo.git','now')").run(mount);
  src.prepare("INSERT INTO workspaces(id,slug,workspace_file,mtime,snapshot_json,updated_at) VALUES('w','sample',?,1,'{}','now')").run(file);src.prepare("INSERT INTO workspace_repositories VALUES('w','r','repo',?,'feature','','worktree',1,0)").run(mount);
  const settings=path.join(root,'local-settings.json');fs.writeFileSync(settings,JSON.stringify({database:src.name}));
  const shared=path.join(root,'shared'),target=openDatabase(path.join(shared,'.workbench'));importStandalone(src.name,target);target.close();src.close();
  const options={dataRoot:shared,projectRoot:path.resolve('.'),origin,sessionSecret:'automatic-local-test-signing-key-12345678',adminPassword:'test-admin-password-1234',localClient:{settingsFile:settings,directory:path.join(root,'private-client'),ownerUsername:'admin'}};
  let app=await buildSharedServer(options);t.after(()=>app.close());
  const sign=await app.inject({method:'POST',url:'/api/auth/login',headers:{origin},payload:{username:'admin',password:'test-admin-password-1234'}});assert.equal(sign.statusCode,200);const cookie=sign.cookies.map(c=>c.name+'='+c.value).join('; ');
  const call=(method,url,payload)=>app.inject({method,url,payload,headers:{origin,cookie}});
  const me=(await call('GET','/api/auth/me')).json();assert(me.defaultDeviceId);
  const workspace=(await call('GET','/api/workspaces/w')).json();assert.equal(workspace.kind,'local');assert.equal(workspace.filePath,file);
  assert.equal((await call('GET','/api/settings')).json().parentFolder,local);assert.equal((await call('GET','/api/settings/ai')).json().model,'private-model');assert.equal((await call('GET','/api/client-capabilities')).statusCode,200);
  const devices=(await call('GET','/api/devices')).json();assert.equal(devices.length,1);assert.equal(devices[0].online,true);assert.equal(fs.readFileSync(file,'utf8'),original);
  const invite=(await call('POST','/api/auth/invites',{})).json().code;const guest=await app.inject({method:'POST',url:'/api/auth/join',headers:{origin},payload:{username:'other',password:'other-password-1234',code:invite}});const guestCookie=guest.cookies.map(c=>c.name+'='+c.value).join('; ');
  const foreign=await app.inject({url:'/api/workspaces/w',headers:{cookie:guestCookie}});assert.equal(foreign.json().kind,'virtual');assert.equal(foreign.json().filePath,'');
  const privateSettings=await app.inject({url:'/api/settings',headers:{cookie:guestCookie,'x-cwm-device':me.defaultDeviceId}});assert.equal(privateSettings.statusCode,409);
  await call('DELETE','/api/workspaces/w/mount');assert.equal((await call('GET','/api/workspaces/w')).json().kind,'virtual');assert(fs.existsSync(file));
  await app.close();app=await buildSharedServer(options);assert.equal((await call('GET','/api/workspaces/w')).json().kind,'virtual');assert.equal((await call('GET','/api/devices')).json().length,1);
});

test('tool detection checks installed executables and respects configured paths',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cwm-tools-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const bin=path.join(root,process.platform==='win32'?'codex.cmd':'codex');fs.writeFileSync(bin,'test',{mode:0o700});
  assert.equal(findCommand('codex',{PATH:root,PATHEXT:'.CMD'}).toLowerCase(),bin.toLowerCase());assert.equal(findCommand(path.join(root,'missing')), '');assert.equal(findCommand(root),'');
});
