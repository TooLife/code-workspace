import path from 'node:path';
import {spawn} from 'node:child_process';
import {bundledCodex} from './tools.ts';
import {launchIde} from '@code-workspace/runtime';
import type {Ide} from '@code-workspace/contracts';
export function terminalInvocation(platform:NodeJS.Platform,cwd:string,command:string,terminal=''):{command:string;args:string[]} {
  if(platform==='win32'){
    const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
    const script='Set-Location -LiteralPath '+quote(cwd)+'; & '+quote(command);
    return {command:'powershell.exe',args:['-NoProfile','-NoExit','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')]};
  }
  if(platform==='linux')return {command:terminal||'x-terminal-emulator',args:['-e',command]};
  throw new Error('macOS 由已有终端适配器启动');
}
export async function launchPortable(target:string,ide:Ide,tools:Record<string,string>,kind:'workspace'|'directory') {
  const key=ide.startsWith('cursor')?(ide==='cursor-cli'?'cursorCli':'cursor'):ide.startsWith('claude')?'claude':ide.startsWith('codex')?'codex':ide.startsWith('opencode')?'opencode':ide;
  const configured=tools[key]||(key==='codex'?bundledCodex():'');
  if(process.platform==='darwin'||!ide.endsWith('-cli'))return launchIde(target,ide,configured,kind);
  const cwd=kind==='directory'?target:path.dirname(target),command=configured||({'codex-cli':'codex','cursor-cli':'cursor-agent','opencode-cli':'opencode','claudecode-cli':'claude'} as Record<string,string>)[ide];
  const invocation=terminalInvocation(process.platform,cwd,command,tools.terminal);
  await new Promise<void>((resolve,reject)=>{const child=spawn(invocation.command,invocation.args,{cwd,detached:true,stdio:'ignore'});child.once('error',reject);child.once('spawn',()=>{child.unref();resolve();});});
}
