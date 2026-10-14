import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Entry } from '@napi-rs/keyring';
export function credentialEntry(account:string){return new Entry('com.code-workspace-manager.local-agent',account,{linux:{store:'secret-service'}});}
export type PrivateState={deviceId:string;ownerId?:string;server:string;credentialRef:string;parentFolder:string;tools:Record<string,string>;workspaceSources?:string[];ignoredBindings?:string[];bindings:Record<string,{filePath:string}>};
export class PrivateStore {
  readonly file:string; state:PrivateState;
  constructor(readonly directory:string, parentFolder:string){
    fs.mkdirSync(directory,{recursive:true,mode:0o700});this.file=path.join(directory,'device.json');
    this.state=fs.existsSync(this.file)?JSON.parse(fs.readFileSync(this.file,'utf8')):{deviceId:'',server:'',credentialRef:randomUUID(),parentFolder:path.resolve(parentFolder),tools:{},bindings:{}};
    this.save();
  }
  save(){const temp=this.file+'.tmp';fs.writeFileSync(temp,JSON.stringify(this.state,null,2)+'\n',{mode:0o600});fs.renameSync(temp,this.file);}
  bindAccount(ownerId:string) {
    if(!/^[0-9a-f-]{36}$/i.test(ownerId))throw new Error("账号标识无效");
    if(this.state.ownerId && this.state.ownerId !== ownerId) {
      const archive=path.join(this.directory,"account-"+this.state.ownerId+".json");fs.writeFileSync(archive,JSON.stringify(this.state),{mode:0o600});
      this.state.bindings={};this.state.tools={};this.state.credentialRef=randomUUID();this.state.parentFolder=path.resolve(process.env.CWM_PARENT||process.env.USERPROFILE||process.env.HOME||this.state.parentFolder);
    }
    this.state.ownerId=ownerId;
  }
  secret(){return credentialEntry(this.state.credentialRef).getPassword()||'';}
  setSecret(value:string){const entry=credentialEntry(this.state.credentialRef);entry.setPassword(value);if(entry.getPassword()!==value)throw new Error('系统凭证库写入未确认');}
}
