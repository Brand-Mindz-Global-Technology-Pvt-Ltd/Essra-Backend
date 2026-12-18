import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {accountRouter,decodeAvatar} from '../src/routes/account.routes.js';
import {errorHandler} from '../src/http.js';

test('account endpoints scope reads and updates to the authenticated user',async t=>{
 const calls=[];const userId='11111111-1111-4111-8111-111111111111';
 const pool={execute:async(sql,values)=>{calls.push({sql,values});if(sql.includes('COUNT(*)'))return [[{total:0}]];if(sql.includes('FROM users WHERE'))return [[{id:userId,customer_number:1,active:1,registration_source:'Admin',internal_notes:'private admin note',name:'Account Test',username:'account-test',email:'account@example.invalid',phone:'+4915112345678',password_hash:'must-not-leak'}]];return [[]];},query:async(sql,values)=>{calls.push({sql,values});return [[]];},getConnection:async()=>({beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){},execute:async(sql,values)=>{calls.push({sql,values});if(sql.includes('FROM users WHERE'))return [[{id:userId,active:true,phone:'+4915112345678'}]];if(sql.includes('FROM sessions'))return [[{token_hash:'a'.repeat(64),csrf_token:'test-csrf'}]];return [[]];}})};
 const app=express();app.use(express.json());app.use('/account',accountRouter(pool,(req,res,next)=>{req.user={id:userId,token_hash:"a".repeat(64)};req.headers["x-csrf-token"]="test-csrf";next();}));app.use(errorHandler);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const base=`http://127.0.0.1:${server.address().port}/account`;
 const profile=await fetch(base);assert.equal(profile.status,200);const data=(await profile.json()).data;assert.equal(data.user.id,userId);assert.equal(data.user.password_hash,undefined);assert.equal(data.user.avatar,null);assert.equal(data.user.customerCode,'essra-01');assert.equal(data.user.registrationSource,'Admin');assert.equal(data.user.status,'Active');assert.equal(data.user.internal_notes,undefined);
 const ownSummary=await fetch(base+'/summary?customerId=someone-else');assert.equal(ownSummary.status,200);const summaryData=(await ownSummary.json()).data;assert.equal(summaryData.customerId,userId);assert.equal(summaryData.notes,undefined);
 assert.equal((await fetch(base+'/orders?page=1')).status,200);
 for(const call of calls)assert.equal(call.values[0],userId);
 const missingOrder=await fetch(base+'/orders/22222222-2222-4222-8222-222222222222');assert.equal(missingOrder.status,404);assert.match(calls.at(-1).sql,/id=\? AND user_id=\?/);assert.equal(calls.at(-1).values[1],userId);
 const inject=await fetch(base,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Updated',phone:'+4915112345678',user_id:'another-user'})});assert.equal(inject.status,422);
 const missing=await fetch(base+'/addresses/22222222-2222-4222-8222-222222222222',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({label:'Home',recipient:'Test',phone:'+4915112345678',line1:'Test street',city:'Berlin',region:'Berlin',postalCode:'10115',country:'Germany'})});assert.equal(missing.status,404);
 const updated=await fetch(base,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Updated',phone:'+4915112345678'})});assert.equal(updated.status,200);assert.equal(calls.at(-1).values.at(-1),userId);
});

test('avatar validation rejects SVG, oversized and malformed raster payloads',()=>{
 for(const value of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/jpeg;base64,aGVsbG8=', 'data:image/jpeg;base64,'+Buffer.alloc(70000).toString('base64')])assert.throws(()=>decodeAvatar(value),error=>error.status===422);
});
