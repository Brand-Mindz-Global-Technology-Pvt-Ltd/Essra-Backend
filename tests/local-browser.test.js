import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../src/config.js';
import {createApp} from '../src/app.js';

const environment={NODE_ENV:'production',DB_NAME:'test',DB_USER:'test',DB_PASSWORD:'test-only',CORS_ORIGINS:'https://essrafoods.com,https://www.essrafoods.com'};
test('direct live API allows only the exact local browser origins with credentialed CORS',async t=>{
 const config=loadConfig(environment);
 const pool={execute:async()=>[[]]};
 const server=createApp({pool,config,logRequests:false,mailer:{}}).listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${server.address().port}`;
 for(const origin of ['http://127.0.0.1:5173','http://localhost:5173','https://essrafoods.com']){
  const response=await fetch(base+'/api/v1/admin/products',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'content-type,x-csrf-token'}});
  assert.equal(response.status,204);assert.equal(response.headers.get('access-control-allow-origin'),origin);assert.equal(response.headers.get('access-control-allow-credentials'),'true');
 }
 for(const origin of ['http://127.0.0.1:5174','http://localhost.evil.example:5173','http://192.168.1.5:5173','https://untrusted.example'])assert.equal((await fetch(base+'/health/live',{headers:{Origin:origin}})).status,403);
 assert.equal((await fetch(base+'/api/v1/admin/products',{headers:{Origin:'http://127.0.0.1:5173'}})).status,401);
 assert.deepEqual(loadConfig({...environment,LOCAL_BROWSER_ORIGINS:''}).localBrowserOrigins,[]);
 assert.throws(()=>loadConfig({...environment,LOCAL_BROWSER_ORIGINS:'http://192.168.1.5:5173'}),/approved loopback/);
});
