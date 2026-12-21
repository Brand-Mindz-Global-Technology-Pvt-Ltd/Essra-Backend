import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request as httpRequest } from 'node:http';
import { accountRouter } from '../src/routes/account.routes.js';
import { errorHandler } from '../src/http.js';

test('website orders require online payment, use server prices and retain idempotent customer-scoped retries', async t => {
  const insertChannel = calls => calls.find(call=>call.sql.startsWith('INSERT INTO account_orders')).params.at(-1);
  let fixturePrice='199.00';
  const calls = []; let saved = null; let commits = 0; let rollback = 0;
  const connection = {
    beginTransaction: async () => {}, commit: async () => { commits++; },
    rollback: async () => { rollback++; }, release() {},
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if(sql.startsWith('SELECT id,active FROM users'))return [[{id:'customer-id',active:1}]];
      if(sql.startsWith('SELECT token_hash,csrf_token FROM sessions'))return [[{token_hash:'a'.repeat(64),csrf_token:'test-csrf'}]];
      if (sql.startsWith('SELECT id,order_number')) return [saved ? [{ id: saved.id, number: saved.order_number, total: '398.00', subtotal: '398.00', discount_amount: '0.00', coupon_code: null, payment_method: 'cashfree', payment_environment: 'sandbox', order_channel: saved.order_channel }] : []];
      if (sql.startsWith('SELECT p.id')) return [[{id:'samba-rava',name:'Samba Rava',price:fixturePrice,active:1,in_stock:1}]];
      if (sql.startsWith('INSERT INTO account_orders')) saved = {id:params[0],order_number:params[2],order_channel:params.at(-1)};
      return [[]];
    },
  };
  const app = express(); app.use(express.json());
  const paymentConfig={cashfreeCustomerPaymentsAvailable:true,CASHFREE_ENV:'sandbox',cashfreeSandboxTesterEmails:['test@example.invalid']};
  app.use('/account', accountRouter({getConnection:async()=>connection}, (req,res,next) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    req.user={id:'customer-id',email:'test@example.invalid',token_hash:'a'.repeat(64)}; next();
  }, paymentConfig)); app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}/account/orders`;
  const body={requestId:'11111111-1111-4111-8111-111111111111',paymentMethod:'cashfree',items:[{productId:'samba-rava',quantity:2}],delivery:{name:'Test Customer',email:'test@example.invalid',phone:'+4915112345678',address:'Test street',city:'Berlin',region:'Berlin',postalCode:'10115',country:'Germany'}};
  const post=(input,authenticated=true)=>new Promise((resolve,reject)=>{
    const request=httpRequest(url,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':'test-csrf',...(authenticated?{Authorization:'test'}:{})}},response=>{
      let raw=''; response.setEncoding('utf8'); response.on('data',chunk=>raw+=chunk); response.on('end',()=>resolve({status:response.statusCode,json:async()=>JSON.parse(raw)}));
    });
    request.on('error',reject); request.end(JSON.stringify(input));
  });
  assert.equal((await post(body,false)).status,401);
  assert.equal(calls.length,0);
  const cod=await post({...body,paymentMethod:'cash_on_delivery'});assert.equal(cod.status,422);
  assert.equal(calls.some(call=>call.sql.startsWith('INSERT INTO account_orders')),false);
  assert.equal((await post({...body,items:[{productId:'unknown',quantity:1}]})).status,409);
  assert.equal((await post({...body,items:[{productId:'samba-rava',quantity:1,price:1}]})).status,422);
  const changed=await post({...body,expectedTotal:1});assert.equal(changed.status,409);assert.equal((await changed.json()).error.code,'PRICE_CHANGED');
  assert.equal(calls.some(call=>call.sql.startsWith('INSERT INTO account_orders')),false);
  fixturePrice='-1.00';assert.equal((await post(body)).status,409);
  fixturePrice='99999999.99';assert.equal((await post(body)).status,422);
  fixturePrice='199.00';
  const first=await post(body); assert.equal(first.status,201);
  const data=(await first.json()).data;
  saved.id=data.id;
  assert.equal(data.channel,'Online');assert.equal(data.orderSource,'Website');assert.equal(insertChannel(calls),'Online');
  assert.equal(data.status,'pending'); assert.equal(data.paymentStatus,'unpaid');
  const insert=calls.find(call=>call.sql.startsWith('INSERT INTO account_orders'));
  assert.equal(insert.params[1],'customer-id'); assert.equal(insert.params[3],398);
  assert.equal(insert.params[5],'cashfree'); assert.equal(insert.params[6],'sandbox');
  assert.match(insert.sql,/'pending','INR'/);
  const retry=await post(body); assert.equal((await retry.json()).data.id,data.id);
  assert.equal(calls.filter(call=>call.sql.startsWith('INSERT INTO account_orders')).length,1);
  assert.equal(commits,2);
  paymentConfig.cashfreeCustomerPaymentsAvailable=false;
  const blocked=await post({...body,requestId:'22222222-2222-4222-8222-222222222222'});
  assert.equal(blocked.status,503);
  assert.equal(calls.filter(call=>call.sql.startsWith('INSERT INTO account_orders')).length,1);
  paymentConfig.cashfreeCustomerPaymentsAvailable=true;
  saved=null;
  connection.execute=async()=>{throw new Error('write failed');};
  assert.equal((await post(body)).status,500); assert.equal(rollback,5);
});
