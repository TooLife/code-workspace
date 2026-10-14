import type {WorkbenchDatabase} from '../../local-server/src/database.ts';
export function publicVersionInput(db:WorkbenchDatabase,id:string){
  const version=db.prepare('SELECT id,name,notes_md,created_at,updated_at,release_date,archived_at,published_at,schedule_order FROM versions WHERE id=?').get(id);
  if(!version)throw new Error('版本不存在');
  const requirements=db.prepare('SELECT r.* FROM requirements r JOIN version_requirements vr ON vr.requirement_id=r.id WHERE vr.version_id=?').all(id);
  const links=db.prepare('SELECT * FROM version_requirements WHERE version_id=?').all(id);
  const mounts=db.prepare(`SELECT er.requirement_id,er.repository_id,er.branch,er.from_ref,er.mode FROM effective_requirement_repositories er JOIN version_requirements vr ON vr.requirement_id=er.requirement_id WHERE vr.version_id=?`).all(id);
  const repositories=db.prepare(`SELECT DISTINCT r.id,r.alias,r.remote_url,r.review_enabled,r.commit_compare_branch,r.subpath FROM repositories r JOIN effective_requirement_repositories er ON er.repository_id=r.id JOIN version_requirements vr ON vr.requirement_id=er.requirement_id WHERE vr.version_id=?`).all(id);
  return {version,requirements,links,mounts,repositories};
}
/** Reports are shared intentionally; strip machine locations and private diagnostics first. */
export function publicReport(snapshot:any):any {
  const strip=(value:any):any=>{
    if(Array.isArray(value))return value.map(strip);
    if(!value||typeof value!=='object')return value;
    const row:Record<string,any>={};
    for(const [key,v] of Object.entries(value)){
      if(/^(workspaceFile|canonical_path|folder_path|folderPath|filePath|cwd|path|remote_url|remoteUrl|apiKey|apiKeyRef|error)$/.test(key))continue;
      row[key]=strip(v);
    }
    if(value.error)row.error='本机仓库检查失败，请由执行者检查私有日志';
    return row;
  };
  return {...strip(snapshot),workspaceFile:'',inputHash:undefined};
}
