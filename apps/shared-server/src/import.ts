import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type {WorkbenchDatabase} from '../../local-server/src/database.ts';
import {initializeSharedStore} from './store.ts';
/** Copy portable business data. Never copy settings, paths, raw report evidence, sessions or job logs. */
export function importStandalone(sourceFile:string,target:WorkbenchDatabase,dryRun=false) {
  const source=new Database(sourceFile,{readonly:true,fileMustExist:true});
  try {
    const rows=(table:string)=>source.prepare('SELECT * FROM '+table).all() as any[];
    const tables=['repositories','requirements','workspaces','workspace_repositories','requirement_repositories','acceptance_items','versions','version_requirements','release_numbering'];
    const exported=Object.fromEntries(tables.map(table=>[table,rows(table)]));
    const sourceId=createHash('sha256').update(JSON.stringify(exported.requirements.map(r=>r.id).sort())+'\0'+JSON.stringify(exported.repositories.map(r=>r.id).sort())+'\0'+JSON.stringify(exported.workspaces.map(r=>r.id).sort())).digest('hex');
    initializeSharedStore(target);
    const counts=Object.fromEntries(tables.map(table=>[table,exported[table].length]));
    if(target.prepare('SELECT source_id FROM shared_imports WHERE source_id=?').get(sourceId))return {counts,alreadyImported:true,dryRun};
    if(['repositories','requirements','versions','workspaces'].some(t=>target.prepare('SELECT 1 FROM '+t+' LIMIT 1').get()))throw new Error('只允许导入空共享数据域，避免按名称错误合并；请使用新数据目录');
    const missingRemotes=exported.repositories.filter(r=>!r.remote_url).map(r=>r.alias);
    if(dryRun)return {counts,missingRemotes,dryRun:true};
    target.transaction(()=>{
      for(const row of exported.repositories) target.prepare("INSERT INTO repositories(id,alias,canonical_path,subpath,source_hash,remote_url,updated_at,review_enabled,commit_compare_branch) VALUES(?,?,'',?,'shared-import',?,?,?,?)").run(row.id,row.alias,row.subpath,row.remote_url,row.updated_at,row.review_enabled??1,row.commit_compare_branch||'production');
      for(const table of ['requirements','versions','acceptance_items','version_requirements','requirement_repositories']){
        const columns=(target.prepare('PRAGMA table_info('+table+')').all() as any[]).map(c=>c.name);
        const insert=target.prepare('INSERT INTO '+table+'('+columns.join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
        for(const row of exported[table])insert.run(...columns.map(c=>row[c]??null));
      }
      for(const row of exported.workspaces)target.prepare("INSERT INTO workspaces(id,slug,workspace_file,description,mtime,requirement_id,snapshot_json,updated_at,kind) VALUES(?,?,?,?,?,?,?,?,'virtual')").run(row.id,row.slug,'shared:'+row.id,row.description,row.mtime,row.requirement_id,'{}',row.updated_at);
      for(const row of exported.workspace_repositories)target.prepare("INSERT INTO workspace_repositories VALUES(?,?,?,'',?,?,?,0,?)").run(row.workspace_id,row.repository_id,row.mount_alias,row.branch,row.from_ref,row.mode,row.sort_order);
      for(const row of exported.release_numbering)target.prepare('UPDATE release_numbering SET baseline=? WHERE id=1').run(row.baseline);
      const runs=source.prepare('SELECT id,version_id,result,created_at FROM audit_runs').all() as any[];
      for(const row of runs)target.prepare('INSERT INTO audit_runs VALUES(?,?,?,?,?,?)').run(row.id,row.version_id,row.result,'历史审查结果：'+row.result+'。原始证据保留在原设备数据库。',JSON.stringify({type:'shared-historical-summary'}),row.created_at);
      if((target.pragma('foreign_key_check') as any[]).length)throw new Error('导入后外键检查失败');
      target.prepare('INSERT INTO shared_imports VALUES(?,?)').run(sourceId,new Date().toISOString());
    })();return {counts,missingRemotes,dryRun:false};
  }finally{source.close();}
}
