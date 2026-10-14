import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router-dom';
import {api,isSharedMode,setDevice,selectedDevice} from './api';
import {notify} from './notifications';
type User={id:string;username:string;role:string;defaultDeviceId?:string};
type Device={id:string;name:string;platform:string;online:boolean};
const Account=createContext<{user:User|null;logout:()=>void}>({user:null,logout:()=>{}});
export function SharedGate({children}:{children:ReactNode}){
  const [user,setUser]=useState<User|null>(null),[loaded,setLoaded]=useState(!isSharedMode()),[join,setJoin]=useState(false),[error,setError]=useState('');
  const client=useQueryClient();
  useEffect(()=>{if(!isSharedMode())return;api<User>('/auth/me').then(u=>{setUser(u);setDevice(localStorage.getItem('cwm-device:'+u.id)||u.defaultDeviceId||'');}).catch(()=>{}).finally(()=>setLoaded(true));},[]);
  useEffect(()=>{const expired=()=>{setUser(null);setDevice('');client.clear();};window.addEventListener('cwm-login-required',expired);return()=>window.removeEventListener('cwm-login-required',expired);},[client]);
  async function login(form:HTMLFormElement){setError('');const data=Object.fromEntries(new FormData(form));try{const u=await api<User>(join?'/auth/join':'/auth/login',{method:'POST',body:JSON.stringify(data)});setUser(u);setDevice(localStorage.getItem('cwm-device:'+u.id)||u.defaultDeviceId||'');client.clear();}catch(e){setError((e as Error).message);}}
  const [busy,setBusy]=useState(false);
  if(!isSharedMode())return <>{children}</>;
  if(!loaded)return <div className="shared-login">正在连接共享工作台…</div>;
  if(!user)return <div className="shared-login"><form onSubmit={async e=>{e.preventDefault();setBusy(true);await login(e.currentTarget);setBusy(false);}}><h1>Code Workspace</h1><p>{join?'使用管理员的邀请码创建账号':'登录统一工作台'}</p><label>账号<input name="username" required autoComplete="username" minLength={3}/></label><label>密码<input name="password" type="password" required autoComplete={join?'new-password':'current-password'} minLength={join?12:undefined}/></label>{join&&<label>邀请码<input name="code" required autoComplete="off"/></label>}{error&&<p role="alert">{error}</p>}<button className="primary" disabled={busy}>{busy?'处理中…':join?'创建账号':'登录'}</button><button type="button" disabled={busy} onClick={()=>{setJoin(v=>!v);setError('');}}>{join?'返回登录':'使用邀请码注册'}</button></form></div>;
  return <Account.Provider value={{user,logout:()=>{void api('/auth/logout',{method:'POST',body:'{}'}).then(()=>{setUser(null);setDevice('');client.clear();});}}}>{children}</Account.Provider>;
}
export function DeviceControl(){
  const {user,logout}=useContext(Account),client=useQueryClient();
  const devices=useQuery({queryKey:['devices'],queryFn:()=>api<Device[]>('/devices'),refetchInterval:10000});
  const menu=useRef<HTMLDetailsElement>(null);
  useEffect(()=>{
    const dismiss=(event:PointerEvent)=>{if(menu.current&&!menu.current.contains(event.target as Node))menu.current.open=false;};
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape'&&menu.current?.open){menu.current.open=false;menu.current.querySelector('summary')?.focus();}};
    document.addEventListener('pointerdown',dismiss);document.addEventListener('keydown',escape);
    return()=>{document.removeEventListener('pointerdown',dismiss);document.removeEventListener('keydown',escape);};
  },[]);
  const online=Boolean(devices.data?.find(d=>d.id===selectedDevice())?.online);
  return <div className="shared-device-control">
    {(devices.data?.length||0)>1?<label className="device-switch"><span className={'device-dot '+(online?'online':'offline')}/><select aria-label="当前设备" value={selectedDevice()} onChange={e=>{setDevice(e.target.value);localStorage.setItem('cwm-device:'+user!.id,e.target.value);client.clear();}}><option value="">选择本机设备</option>{devices.data?.map(d=><option key={d.id} value={d.id}>{d.name} · {d.online?'在线':'离线'}</option>)}</select></label>:<span className={'device-status '+(online?'online':'offline')} role="status"><i/><span>{devices.isLoading?'正在读取设备':devices.error?'设备状态读取失败':online?'本机已连接':'本机工具未连接'}</span></span>}
    <details ref={menu} className="account-menu"><summary aria-label={'账号菜单：'+user?.username}><span className="account-avatar" aria-hidden="true">{user?.username.slice(0,1).toUpperCase()}</span><span className="account-name">{user?.username}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></summary><div className="account-dropdown"><div className="account-info"><strong>{user?.username}</strong><span>{user?.role==='admin'?'管理员':'成员'}</span></div><Link to="/settings" onClick={()=>{if(menu.current)menu.current.open=false;}}>账号与设置<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg></Link><button type="button" onClick={()=>{if(menu.current)menu.current.open=false;logout();}}><span>退出登录</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H3v10h3M7 8h7M11 5l3 3-3 3"/></svg></button></div></details>
  </div>;
}
export function SettingsSymbol({name}:{name:'folder'|'agent'|'key'|'bell'|'users'}){
  const paths={folder:<><path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="M3 8h18"/></>,agent:<><rect x="4" y="6" width="16" height="14" rx="4"/><path d="M12 6V3M8 12h.01M16 12h.01M9 16h6M1 11v4M23 11v4"/></>,key:<><circle cx="8" cy="15" r="5"/><path d="m12 11 8-8M17 6l3 3M15 8l3 3"/></>,bell:<><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4M12 2v1"/></>,users:<><circle cx="9" cy="7" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M17 4a3 3 0 0 1 0 6M21 21v-3a6 6 0 0 0-4-5"/></>};
  return <span className="settings-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg></span>;
}
const SettingsAccess=createContext(true);
export const useSettingsAccess=()=>useContext(SettingsAccess);
function WorkspaceDirectoryInput({defaultValue,saving,pickable}:{defaultValue:string;saving:boolean;pickable:boolean}){
  const [value,setValue]=useState(defaultValue),[browserError,setBrowserError]=useState('');
  const picker=useMutation({
    mutationFn:()=>api<{path:string}|undefined>('/dialogs/select-directory',{method:'POST',body:JSON.stringify({initialPath:value||undefined})}),
    onSuccess:selection=>{if(selection?.path)setValue(selection.path);},
  });
  function chooseDirectory(){
    setBrowserError('');
    if(!pickable){setBrowserError('当前设备未连接，请在这台电脑上选择目录。');return;}
    picker.mutate();
  }
  return <><label>Workspace 存储目录<div className="directory-input-row"><input aria-label="Workspace 存储目录" name="parentFolder" value={value} onChange={e=>{setValue(e.target.value);setBrowserError('');}} required disabled={saving||picker.isPending}/><button type="button" disabled={saving||picker.isPending} onClick={chooseDirectory}>{picker.isPending?'选择中…':'选择目录'}</button><button className="primary" disabled={saving||picker.isPending}>{saving?'保存中…':'保存目录'}</button></div></label>{browserError&&<small role="alert" className="path-picker-error">{browserError}</small>}{picker.error&&<small role="alert" className="path-picker-error">{picker.error.message}，也可以直接输入路径</small>}</>;
}
function AccountDirectorySettings({parentFolder,online,saving,onSave,children}:{parentFolder:string;online:boolean;saving:boolean;onSave:(parentFolder:string)=>void;children?:ReactNode}){
  const [error,setError]=useState('');
  return <article className="settings-section settings-directory"><div className="settings-card-heading"><SettingsSymbol name="folder"/><div><h2>本地目录</h2><p>新 Workspace 的默认存储位置</p></div></div><form onSubmit={e=>{e.preventDefault();const folder=String(new FormData(e.currentTarget).get('parentFolder')||'');if(!online){setError('当前设备未连接，目录保存在这台电脑上。');return;}setError('');onSave(folder);}}><WorkspaceDirectoryInput key={parentFolder} defaultValue={parentFolder} saving={saving} pickable={online}/><p className="settings-hint">目录保存在当前设备上，已有挂载保留原位置。</p></form>{children}{error&&<p role="alert">{error}</p>}</article>;
}
export function SharedSettings({children}:{children?:ReactNode}){
  const {user}=useContext(Account),client=useQueryClient();
  const devices=useQuery({queryKey:['devices'],queryFn:()=>api<Device[]>('/devices'),refetchInterval:5000});
  const selected=devices.data?.find(d=>d.id===selectedDevice());
  const available=Boolean(selected?.online);
  const capabilities=useQuery({queryKey:['client-capabilities',selectedDevice()],queryFn:()=>api<{tools:string[];agents:string[]}>('/client-capabilities'),enabled:Boolean(selected?.online)});
  const [invite,setInvite]=useState(''),[advanced,setAdvanced]=useState(false);
  const invitation=useMutation({mutationFn:()=>api<{code:string}>('/auth/invites',{method:'POST',body:'{}'}),onSuccess:data=>setInvite(data.code)});
  const settings=useQuery({queryKey:['private-settings',selectedDevice()],queryFn:()=>api<any>('/settings'),enabled:Boolean(selected?.online)});
  const save=useMutation({mutationFn:(body:unknown)=>api('/settings',{method:'PATCH',body:JSON.stringify(body)}),onSuccess:()=>{notify('本机设置已保存');void client.invalidateQueries();}});
  const agentLabels:Record<string,string>={cursor:'Cursor',claude:'Claude Code',codex:'Codex',opencode:'OpenCode'};
  const toolLabels:Record<string,string>={vscode:'VS Code',cursor:'Cursor',idea:'IntelliJ IDEA',claude:'Claude Code CLI',codex:'Codex',cursorCli:'Cursor Agent CLI',opencode:'OpenCode CLI'};
  return <SettingsAccess.Provider value={available}><section className="page enter shared-settings"><header className="shared-settings-heading"><div><h1>设置</h1></div><span className="settings-scope">仅当前账号 · 本机配置</span></header>
    <div className="shared-settings-local"><AccountDirectorySettings parentFolder={available&&settings.data?.parentFolder||''} online={available&&Boolean(settings.data)} saving={save.isPending} onSave={parentFolder=>{if(settings.data)save.mutate({parentFolder,tools:settings.data.tools});}}><form onSubmit={e=>{e.preventDefault();const form=new FormData(e.currentTarget);save.mutate({parentFolder:settings.data.parentFolder,tools:Object.fromEntries(Object.keys(settings.data.tools).map(k=>[k,form.get(k)]))});}}><div className="directory-options"><p>已有挂载保留原位置</p><button type="button" className="settings-text-button" aria-expanded={advanced} aria-controls="settings-tool-fields" onClick={()=>setAdvanced(v=>!v)}>{advanced?'收起工具命令':'自定义工具命令'}<svg viewBox="0 0 16 16" aria-hidden="true" className={advanced?'expanded':''}><path d="m4 6 4 4 4-4"/></svg></button></div><div id="settings-tool-fields" className="settings-tool-grid" hidden={!advanced}>{Object.entries(toolLabels).map(([key])=>[key,settings.data?.tools?.[key]||""]).map(([key,value])=><label key={key}>{toolLabels[key]||key}<input key={selectedDevice()+String(value)} name={key} defaultValue={String(value)} disabled={!available||!settings.data||save.isPending} placeholder="自动检测，或指定程序路径"/></label>)}<button className="primary" disabled={!available||!settings.data||save.isPending}>保存工具命令</button></div></form></AccountDirectorySettings><article className="settings-section settings-agents"><div className="settings-card-heading"><SettingsSymbol name="agent"/><div><h2>本机 Agent</h2><p>自动识别已安装的工具</p></div><span className="settings-count">{capabilities.data?.agents.length||0} 个可用</span></div><div className="settings-agent-list">{Object.keys(agentLabels).map(id=><span key={id} className={'settings-agent-chip agent-'+id}><span className="agent-initial" aria-hidden="true">{(agentLabels[id]||id).slice(0,1)}</span>{agentLabels[id]||id}<i aria-label={available&&capabilities.data?.agents.includes(id)?"可用":"未检测"} style={available&&capabilities.data?.agents.includes(id)?undefined:{background:"#cbd2dc"}}/></span>)}</div>{!available?<p className="settings-hint">当前浏览器无法检测本机工具。</p>:capabilities.isLoading?<p className="settings-hint">正在检测本机工具…</p>:!capabilities.data?.agents.length&&<p className="settings-hint">尚未检测到 Agent，安装后会自动识别。</p>}</article></div><div className="shared-settings-integrations">{children}</div>
    {user?.role==='admin'&&<article className="settings-section settings-members"><div className="settings-card-heading"><SettingsSymbol name="users"/><div><h2>邀请成员</h2><p>邀请同事加入共享工作台</p></div></div><div className="settings-invitation">{invite&&<div><code>{invite}</code><small>24 小时有效 · 仅可使用一次</small></div>}<button disabled={invitation.isPending} onClick={()=>invitation.mutate()}>{invitation.isPending?'生成中…':'生成邀请码'}</button></div></article>}
    {[invitation.error,settings.error,save.error].filter(Boolean).map((e,i)=><p role="alert" key={i}>{(e as Error).message}</p>)}
  </section></SettingsAccess.Provider>;
}
export function SharedMount({workspace}:{workspace:{id:string;kind?:string;deviceOnline?:boolean}}){
  const client=useQueryClient();
  const devices=useQuery({queryKey:['devices'],queryFn:()=>api<Device[]>('/devices'),refetchInterval:10000});
  const online=Boolean(devices.data?.find(device=>device.id===selectedDevice())?.online);
  const mount=useMutation({mutationFn:()=>api('/workspaces/'+workspace.id+'/mount',{method:'POST',body:'{}'}),onSuccess:()=>void client.invalidateQueries()});
  const unmount=useMutation({mutationFn:()=>api('/workspaces/'+workspace.id+'/mount',{method:'DELETE'}),onSuccess:()=>void client.invalidateQueries()});
  return <div className="shared-mount">{workspace.kind==='local'?<button type="button" disabled={!online||unmount.isPending} onClick={()=>unmount.mutate()}>{unmount.isPending?'处理中…':'解除本机挂载'}</button>:<button type="button" disabled={!online||mount.isPending} onClick={()=>mount.mutate()}>{mount.isPending?'正在挂载…':'挂载到本机'}</button>}{(mount.error||unmount.error)&&<p role="alert">{(mount.error||unmount.error)?.message}</p>}</div>;
}
