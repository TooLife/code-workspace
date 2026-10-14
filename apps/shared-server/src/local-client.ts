import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {WorkbenchDatabase} from '../../local-server/src/database.ts';
import {getConfig,ensureConfig,setConfig} from '../../local-server/src/config-store.ts';
import {openDatabase} from '../../local-server/src/database.ts';
import {PrivateStore} from '../../local-agent/src/private-store.ts';
import {createOperations} from '../../local-agent/src/operations.ts';
import {DeviceBridge} from './bridge.ts';
import {digest,token} from './store.ts';
export type AutomaticLocalOptions={settingsFile:string;directory:string;ownerUsername:string};
/** The installed workstation runtime connects its OS owner's account without a pairing workflow. */
export async function registerAutomaticLocalClient(app:FastifyInstance,db:WorkbenchDatabase,bridge:DeviceBridge,options:AutomaticLocalOptions) {
  const owner=db.prepare('SELECT id FROM shared_users WHERE username=?').get(options.ownerUsername) as {id:string}|undefined;
  if(!owner||!fs.existsSync(options.settingsFile))return;
  const pointer=JSON.parse(fs.readFileSync(options.settingsFile,'utf8')) as {database?:string};
  if(!pointer.database||!path.isAbsolute(pointer.database)||!fs.existsSync(pointer.database))return;
  const source=new Database(pointer.database,{readonly:true,fileMustExist:true});
  let store:PrivateStore;
  try {
    const settings=getConfig<any>(source,'workbench');
    if(!settings?.parentFolder||!fs.existsSync(settings.parentFolder))return;
    store=new PrivateStore(options.directory,settings.parentFolder);
    const first=!store.state.ownerId;store.bindAccount(owner.id);
    if(first){store.state.tools={...settings.tools};store.state.workspaceSources=settings.workspaceSources||[];}
    if(!store.state.deviceId)store.state.deviceId=randomUUID();
    const existing=db.prepare('SELECT owner_id,revoked_at FROM shared_devices WHERE id=?').get(store.state.deviceId) as any;
    if(existing&&(existing.owner_id!==owner.id||existing.revoked_at))return;
    if(!existing)db.prepare('INSERT INTO shared_devices VALUES(?,?,?,?,?,NULL)').run(store.state.deviceId,owner.id,os.hostname(),process.platform,digest(token()));
    // Existing files are associated only by the already shared entity ID, never by a guessed name.
    for(const row of source.prepare("SELECT id,workspace_file FROM workspaces WHERE kind='local'").all() as Array<{id:string;workspace_file:string}>){
      if(!store.state.bindings[row.id]&&!store.state.ignoredBindings?.includes(row.id)&&fs.existsSync(row.workspace_file)&&db.prepare('SELECT id FROM workspaces WHERE id=?').get(row.id))store.state.bindings[row.id]={filePath:row.workspace_file};
    }
    store.save();
    const privateDb=openDatabase(path.join(store.directory,'private',owner.id));
    try {ensureConfig(privateDb);for(const key of ['ai','notifications']){const value=getConfig(source,key);if(value&&!getConfig(privateDb,key))setConfig(privateDb,key,value);}}finally{privateDb.close();}
  } finally {source.close();}
  const operations=await createOperations(store!);
  bridge.attachLocal(store!.state.deviceId,operations.execute);
  app.addHook('onClose',async()=>{bridge.revoke(store!.state.deviceId);await operations.close();});
}
