import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const exists=(file:string)=>{try{return fs.statSync(file).isFile()||fs.statSync(file).isDirectory();}catch{return false;}};
export function findCommand(command:string,env:NodeJS.ProcessEnv=process.env,platform:NodeJS.Platform=process.platform):string {
  if(!command)return '';
  const paths=platform==='win32'?path.win32:path.posix;
  if(paths.isAbsolute(command)){try{if(!fs.statSync(command).isFile())return '';if(platform!=='win32')fs.accessSync(command,fs.constants.X_OK);return command;}catch{return '';}}
  const extensions=platform==='win32'?['',...(env.PATHEXT||'.COM;.EXE;.BAT;.CMD').split(';')]:[''];
  for(const folder of (env.PATH||'').split(platform==='win32'?';':':'))for(const extension of extensions){const candidate=paths.join(folder,command+extension);try{if(fs.statSync(candidate).isFile()){if(platform!=='win32')fs.accessSync(candidate,fs.constants.X_OK);return candidate;}}catch{}}
  return '';
}
export function bundledCodex(home=os.homedir()):string {
  if(process.platform!=='darwin')return '';
  for(const name of ['Codex.app','ChatGPT.app'])for(const root of ['/Applications',path.join(home,'Applications')]){
    const candidate=path.join(root,name,'Contents','Resources','codex-cli','bin','codex');
    if(findCommand(candidate))return candidate;
  }
  return '';
}
export function detectClientTools(configured:Record<string,string>,home=os.homedir()) {
  const app=(names:string[])=>process.platform==='darwin'&&names.some(name=>exists(path.join('/Applications',name))||exists(path.join(home,'Applications',name)));
  const command=(key:string,fallback:string)=>Boolean(findCommand(configured[key]||fallback));
  const available:string[]=[];
  if(command('vscode','code')||app(['Visual Studio Code.app']))available.push('vscode');
  if(command('cursor','cursor')||app(['Cursor.app']))available.push('cursor','cursor-agent');
  if(command('idea','idea')||app(['IntelliJ IDEA.app','IntelliJ IDEA CE.app']))available.push('idea');
  const codex=command('codex','codex')||Boolean(bundledCodex(home)),claude=command('claude','claude'),opencode=command('opencode','opencode');
  if(app(['Codex.app'])||Boolean(bundledCodex(home)))available.push('codex');
  if(app(['Claude.app']))available.push('claude');
  if(app(['OpenCode.app']))available.push('opencode');
  if(codex)available.push('codex-cli');if(claude)available.push('claudecode-cli');if(opencode)available.push('opencode-cli');if(command('cursorCli','cursor-agent'))available.push('cursor-cli');
  return {platform:process.platform,tools:available,agents:['cursor','claude','codex','opencode'].filter(name=>name==='cursor'?available.includes('cursor')||available.includes('cursor-cli'):name==='claude'?claude||available.includes('claude'):name==='codex'?codex||available.includes('codex'):opencode||available.includes('opencode'))};
}
