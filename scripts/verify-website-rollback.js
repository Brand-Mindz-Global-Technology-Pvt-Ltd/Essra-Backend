// Local rehearsal only: no .env, no ambient DB configuration, no production host.
import {readFile,writeFile,realpath} from 'node:fs/promises';
import {resolve,relative,sep} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import mysql from 'mysql2/promise';
import {migrate} from './migrate.js';
const backend=fileURLToPath(new URL('../',import.meta.url));
const directory=await realpath(resolve(process.argv[2]||''));
const allowed=await realpath(resolve(backend,'tmp/section2-rollback'));
if(relative(allowed,directory).startsWith('..')||!relative(allowed,directory))throw Error('Choose a generated local rollback directory');
const m=JSON.parse(await readFile(resolve(directory,'manifest.json'),'utf8'));
for(const label of ['backend','frontend']){
 const data=await readFile(resolve(directory,m[label+'Archive']));
 if(createHash('sha256').update(data).digest('hex')!==m[label+'ArchiveSha256'])throw Error('Rollback archive hash mismatch');
}
const options={host:'127.0.0.1',port:33317,user:'root',password:'essra_local_test_only',timezone:'Z'},root=await mysql.createConnection(options),name='essra_rollback_test_'+randomUUID().replaceAll('-','');
let db,server;
try{
 await root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
 const config={DB_HOST:options.host,DB_PORT:options.port,DB_USER:options.user,DB_PASSWORD:options.password,DB_NAME:name,DB_SSL:'false'};
 await migrate(config);
 const url=path=>pathToFileURL(resolve(directory,'backend-review',path)).href;
 const {createDatabase}=await import(url('src/database.js'));
 const {loadConfig}=await import(url('src/config.js'));
 const {createApp}=await import(url('src/app.js'));
 const oldConfig=loadConfig({NODE_ENV:'test',...config,DB_PORT:String(options.port),CORS_ORIGINS:'http://127.0.0.1:5173'});
 db=createDatabase(oldConfig);await db.execute('SELECT 1'); // Exercises original exact-schema guard with 001?019 retained.
 const user=randomUUID(),order=randomUUID();
 await db.execute("INSERT INTO users(id,name,email) VALUES(?,'Rollback fixture','rollback@example.invalid')",[user]);
 await db.execute("INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items) VALUES(?,?,'ROLLBACK-LOCAL','pending','INR',10,'[]')",[order,user]);
 const actor=randomUUID(),record=randomUUID();
 await db.execute("INSERT INTO admin(id,name,email) VALUES(?,'Rollback financial fixture','rollback-finance@example.invalid')",[actor]);
 await db.execute("INSERT INTO order_financial_records(id,order_id,reference,source,kind,status,amount,currency,transaction_at,evidence_reference,created_by,updated_by) VALUES(?,?,'ROLLBACK-PAYMENT','AdminVerified','Payment','Completed',10,'INR',UTC_TIMESTAMP(),'Local fixture',?,?)",[record,order,actor,actor]);
 await db.execute("UPDATE account_orders SET status='shipped' WHERE id=?",[order]);
 const [[financial]]=await db.execute('SELECT amount FROM order_financial_records WHERE id=?',[record]);if(financial.amount!=='10.00')throw Error('Rollback lost financial evidence');
 const [[coverage]]=await db.execute('SELECT COUNT(*) n FROM order_financial_reconciliations WHERE order_id=?',[order]);if(coverage.n!==0)throw Error('Unexpected legacy coverage assertion');

 const [[row]]=await db.execute('SELECT order_channel FROM account_orders WHERE id=?',[order]);if(row.order_channel!=='Unverified')throw Error('Legacy insert compatibility failed');
 const app=createApp({pool:db,config:oldConfig,logRequests:false});server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 for(const[path,status]of [['/health/ready',200],['/api/v1/auth/me',401],['/api/v1/admin/auth/me',401]]){
  const r=await fetch('http://127.0.0.1:'+server.address().port+path);if(r.status!==status)throw Error('Rollback API check failed: '+path);
 }
 for(const path of ['/api/v1/auth/signup','/api/v1/auth/google','/api/v1/auth/signup/verify']) {
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  if(response.status!==503)throw Error('Rollback registration guard missing');
 }
 const guard=await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/account',{method:'PATCH',headers:{'Content-Type':'application/json'},body:'{}'});
 if(guard.status!==503)throw Error('Rollback profile-write guard missing');
 for(const [path,method] of [['/api/v1/account/avatar','PUT'],['/api/v1/account/addresses','POST']]){const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:{'Content-Type':'application/json'},body:'{}'});if(r.status!==503)throw Error('Rollback account-write guard missing');}
 const consent=randomUUID();await db.execute("INSERT INTO customer_consents(id,user_id,policy_version,accepted_at,method) VALUES(?,?,'local-fixture',UTC_TIMESTAMP(),'EmailOTP')",[consent,user]);
 const [[retainedConsent]]=await db.execute('SELECT COUNT(*) n FROM customer_consents WHERE id=?',[consent]);if(retainedConsent.n!==1)throw Error('Consent retention failed');
 m.localRehearsal={schema019Readiness:true,registrationAndUnverifiedMobileWritesPaused:true,consentTablesPreserved:true,legacyOrderInsert:true,financialEvidencePreserved:true,legacyFinancialCoverageUnverified:true,statusUpdate:true,unauthenticatedEndpointsProtected:true,verifiedAt:new Date().toISOString()};
 await writeFile(resolve(directory,'manifest.json'),JSON.stringify(m,null,2));console.log(JSON.stringify(m.localRehearsal));
}finally{
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}if(db)await db.end();
 if(!/^essra_rollback_test_[a-f0-9]{32}$/.test(name))throw Error('Unsafe local cleanup');await root.query(`DROP DATABASE \`${name}\``);await root.end();
}
