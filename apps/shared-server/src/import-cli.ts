import path from 'node:path';
import fs from 'node:fs';
import {openDatabase} from '../../local-server/src/database.ts';
import {importStandalone} from './import.ts';
const source=process.argv[2],root=process.argv[3];if(!source||!root)throw new Error('用法：npm run shared:import -- 原数据库文件 新共享数据目录 [--dry-run]');
fs.mkdirSync(path.resolve(root),{recursive:true,mode:0o700});
const db=openDatabase(path.join(path.resolve(root),'.workbench'));
try{console.log(JSON.stringify(importStandalone(path.resolve(source),db,process.argv.includes('--dry-run')),null,2));}finally{db.close();}
