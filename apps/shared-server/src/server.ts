import {registerAutomaticLocalClient,type AutomaticLocalOptions} from './local-client.ts';
import { buildServer } from '../../local-server/src/server.ts';
import { initializeSharedStore } from './store.ts';
import { registerSharedAuth } from './auth.ts';
import { registerSharedRoutes } from './routes.ts';
import { DeviceBridge } from './bridge.ts';
export function buildSharedServer(options:{dataRoot:string;projectRoot:string;origin:string;allowedOrigins?:string[];sessionSecret:string;adminUsername?:string;adminPassword?:string;localClient?:AutomaticLocalOptions}) {
  return buildServer({parent:options.dataRoot,projectRoot:options.projectRoot,settingsFile:options.dataRoot+'/shared-settings.json',shared:true,watch:false,configure:async(app,contexts)=>{
    const db=contexts.current().db;initializeSharedStore(db);const bridge=new DeviceBridge(db);
    await registerSharedAuth(app,db,bridge,options);
    if(options.localClient)await registerAutomaticLocalClient(app,db,bridge,options.localClient);
    registerSharedRoutes(app,contexts,bridge);
  }});
}
