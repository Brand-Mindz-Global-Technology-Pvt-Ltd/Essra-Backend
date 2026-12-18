import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import express from 'express';
import cookieParser from 'cookie-parser';
import {migrate} from '../../scripts/migrate.js';
import {adminRouter} from '../../src/routes/admin.routes.js';
import {adminMiddleware} from '../../src/routes/adminAuth.routes.js';
import {accountRouter} from '../../src/routes/account.routes.js';
import {authMiddleware} from '../../src/routes/auth.routes.js';
import {digest} from '../../src/security.js';
import {errorHandler} from '../../src/http.js';

// Explicit loopback only. Never loads .env or production DB_* configuration.
test('Section 1.3 profile and history use customer-owned persisted records and shared totals',{skip:process.env.ESSRA_LOCAL_CUSTOMER_TEST!=='1'},async t=>{
 const options={host:'127.0.0.1',port:33317,user:'root',password:'essra_local_test_only',timezone:'Z'};
 const root=await mysql.createConnection(options),dbName=`essra_customer_profile_test_${randomUUID().replaceAll('-','')}`;
 let pool,server;
 try {
  await root.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const config={DB_HOST:'127.0.0.1',DB_PORT:33317,DB_USER:'root',DB_PASSWORD:options.password,DB_NAME:dbName,DB_SSL:'false',cookieName:'essra_session',adminCookieName:'essra_admin_session',production:false,localBrowserOrigins:[]};
  await migrate(config);pool=mysql.createPool({...options,database:dbName,connectionLimit:6});
  const adminId=randomUUID(),token='a'.repeat(64),csrf='profile-admin-csrf';
  await pool.execute('INSERT INTO admin(id,name,email) VALUES(?,?,?)',[adminId,'Profile Admin','essrafoods@gmail.com']);
  await pool.execute('INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))',[digest(token),adminId,csrf]);
  const app=express();app.use(express.json());app.use(cookieParser());app.use('/admin',adminRouter(pool,config,adminMiddleware(pool,config)));app.use('/account',accountRouter(pool,authMiddleware(pool,config)));app.use(errorHandler);
  server=app.listen(33321,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:33321',headers={Cookie:`essra_admin_session=${token}`,'Content-Type':'application/json','X-CSRF-Token':csrf};
  const get=async path=>{const response=await fetch(base+path,{headers});assert.equal(response.status,200);return (await response.json()).data;};
  const address=(type,name)=>({addressType:type,recipient:name,phone:'+919876543210',line1:'Local street',line2:'Second line',landmark:'Local landmark',city:'Tirunelveli',region:'Tamil Nadu',postalCode:'627011',country:'IN',isDefault:true});
  const response=await fetch(base+'/admin/customers',{method:'POST',headers,body:JSON.stringify({name:'Admin Buyer',phone:'+919876543210',email:null,notes:'PRIVATE INITIAL NOTE',addresses:[address('Billing','Bill One'),address('Billing','Bill Two'),address('Shipping','Ship One'),address('Shipping','Ship Two')]})});assert.equal(response.status,201);const buyerId=(await response.json()).data.id;
  const webId=randomUUID();await pool.execute("INSERT INTO users(id,name,email,google_sub,registration_source,internal_notes) VALUES(?,?,?,?,'Website',?)",[webId,'Website Buyer','website@example.invalid','profile-test-sub','PRIVATE WEBSITE NOTE']);
  await pool.execute("INSERT INTO user_addresses(id,user_id,label,recipient,phone,line1,city,region,postal_code,country,is_default) VALUES(?,?,'Historical','Legacy Contact','+919876543210','Legacy street','City','State','627011','India',FALSE)",[randomUUID(),buyerId]);
  const orderIds=[];
  const fixture=[['paid','delivered','INR','100.10'],['unpaid','pending','INR','700.00'],['paid','cancelled','INR','900.00'],['paid','shipped','EUR','20.20'],[null,'pending','INR','500.00'],['partially_refunded','delivered','USD','50.00'],['paid','test','INR','800.00']];
  for(let i=0;i<fixture.length;i++) {
   const id=randomUUID();orderIds.push(id);const [payment,status,currency,total]=fixture[i];
   await pool.execute('INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status,payment_method,tracking_number,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',[id,buyerId,`PROFILE-${i}`,status,currency,total,JSON.stringify([{name:'Legacy Rice',quantity:1,unitPrice:Number(total),lineTotal:Number(total)}]),payment,'cash_on_delivery',i===3?'TRACK-LOCAL':null,`2026-01-0${i+1} 10:00:00`]);
  }
  await pool.execute('INSERT INTO account_order_items(id,order_id,product_name,quantity,unit_price) VALUES(?,?,?,?,?)',[randomUUID(),orderIds[0],'Snapshot Samba Rava',2,'50.05']);
  const otherOrder=randomUUID();await pool.execute("INSERT INTO account_orders(id,user_id,order_number,status,currency,total,items,payment_status) VALUES(?,?,?,'delivered','INR',999,'[]','paid')",[otherOrder,webId,'OTHER-ORDER']);
  await t.test('profile preserves nullable email, original registration source, saved addresses and audit fields',async()=>{
   const buyer=await get('/admin/customers/'+buyerId);assert.equal(buyer.email,null);assert.equal(buyer.registrationSource,'Admin');assert.equal(buyer.customerType,'Offline');assert.equal(buyer.createdBy,'Profile Admin');assert.equal(buyer.addresses.length,5);assert.equal(buyer.notes,'PRIVATE INITIAL NOTE');
   for(const type of ['Billing','Shipping'])assert.equal(buyer.addresses.filter(row=>row.addressType===type&&row.isDefault).length,1);
   assert.equal(buyer.addresses.filter(row=>row.addressType===null).length,1);
   const website=await get('/admin/customers/'+webId);assert.equal(website.customerType,'Online');assert.equal(website.email,'website@example.invalid');
   for(const key of ['password_hash','google_sub','csrf_token','token_hash'])assert.equal(key in website,false);
  });
  await t.test('summary matches list exactly, separates currencies, excludes unpaid/cancelled money and reports unknown dependencies',async()=>{
   const summary=await get(`/admin/customers/${buyerId}/summary`),list=await get(`/admin/customers?search=${buyerId}`);
   assert.equal(summary.totalOrders,6);assert.equal(summary.cancelledOrders,1);assert.equal(summary.lastPurchaseAt,'2026-01-04T10:00:00.000Z');
   assert.deepEqual(summary.purchaseTotals,list.items[0].purchaseTotals);assert.equal(summary.totalOrders,list.items[0].totalOrders);
   assert.deepEqual(summary.purchaseTotals.map(row=>[row.currency,row.amount]),[['EUR',null],['INR',null],['USD',null]]);
   assert.equal(summary.onlineOrders,0);assert.equal(summary.offlineOrders,0);assert.equal(summary.unverifiedOrders,6);assert.ok(summary.refundedAmounts.every(row=>row.amount===null));assert.equal(summary.orderChannelAvailable,true);assert.equal(summary.refundInformationAvailable,false);assert.equal(summary.unknownPaymentOrders,1);
  });
  await t.test('history pages are customer-scoped and contain snapshots, recorded statuses, invoices and tracking',async()=>{
   const all=await get(`/admin/customers/${buyerId}/orders?pageSize=100`);assert.equal(all.total,6);assert.equal(all.items.some(row=>row.number==='OTHER-ORDER'),false);assert.equal(all.items.some(row=>row.number==='PROFILE-6'),false);
   assert.ok(all.items.every(row=>row.channel==='Unverified')); // COD and Admin source must not imply Offline.
   assert.equal(all.items.find(row=>row.id===orderIds[0]).items[0].name,'Snapshot Samba Rava');assert.equal(all.items.find(row=>row.id===orderIds[1]).paymentStatus,'unpaid');assert.equal(all.items.find(row=>row.id===orderIds[3]).trackingNumber,'TRACK-LOCAL');
   const first=await get(`/admin/customers/${buyerId}/orders?pageSize=2`),second=await get(`/admin/customers/${buyerId}/orders?pageSize=2&page=2`);assert.equal(first.items.length,2);assert.equal(second.items.length,2);assert.equal(first.items.some(row=>second.items.some(item=>item.id===row.id)),false);
   const detail=await get(`/admin/customers/${buyerId}/orders/${orderIds[0]}`);assert.equal(detail.invoiceNumber,'INV-PROFILE-0');assert.equal(detail.items[0].lineTotal,100.1);assert.equal(detail.email,null);
   assert.equal((await fetch(base+`/admin/customers/${buyerId}/orders/${otherOrder}`,{headers})).status,404);
   assert.equal((await fetch(base+`/admin/customers/${buyerId}/orders?pageSize=101`,{headers})).status,422);
  });
  await t.test('customers without orders have known zero counts but no invented refunds or channels',async()=>{
   const created=await fetch(base+'/admin/customers',{method:'POST',headers,body:JSON.stringify({name:'No orders',phone:'+919876543214',email:null})});assert.equal(created.status,201);const id=(await created.json()).data.id;
   const summary=await get(`/admin/customers/${id}/summary`);assert.equal(summary.totalOrders,0);assert.equal(summary.cancelledOrders,0);assert.deepEqual(summary.purchaseTotals,[]);assert.equal(summary.lastPurchaseAt,null);assert.ok(summary.refundedAmounts.every(row=>row.amount===null));assert.equal(summary.onlineOrders,0);assert.equal(summary.offlineOrders,0);assert.equal(summary.unverifiedOrders,0);
   const history=await get(`/admin/customers/${id}/orders`);assert.equal(history.total,0);assert.deepEqual(history.items,[]);
  });
  await t.test('existing notes endpoint persists author/date and customer APIs cannot expose private data',async()=>{
   const before=await get('/admin/customers/'+buyerId);
   const saved=await fetch(base+`/admin/customers/${buyerId}/notes`,{method:'PATCH',headers,body:JSON.stringify({notes:'PRIVATE UPDATED NOTE',expectedRevision:before.revision})});assert.equal(saved.status,200);
   const after=await get('/admin/customers/'+buyerId);assert.equal(after.notes,'PRIVATE UPDATED NOTE');assert.equal(after.notesUpdatedBy,'Profile Admin');assert.ok(after.notesUpdatedAt);
   const userToken='b'.repeat(64);await pool.execute('INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))',[digest(userToken),webId,'customer-csrf']);
   const customerHeaders={Cookie:`essra_session=${userToken}`};
   const profile=await (await fetch(base+'/account',{headers:customerHeaders})).text();assert.doesNotMatch(profile,/PRIVATE WEBSITE NOTE|internal_notes|notesUpdated/);
   const ownProfile=JSON.parse(profile).data;
   assert.match(ownProfile.user.customerCode,/^essra-[0-9]{2,}$/);
   assert.equal(ownProfile.user.registrationSource,'Website');
   assert.equal(ownProfile.user.status,'Active');
   const ownResponse=await fetch(base+'/account/summary?customerId='+buyerId,{headers:customerHeaders});
   assert.equal(ownResponse.status,200);const ownSummary=(await ownResponse.json()).data;
   assert.equal(ownSummary.customerId,webId);assert.equal(ownSummary.totalOrders,1);
   const adminSummary=await get(`/admin/customers/${webId}/summary`);
   assert.deepEqual(ownSummary.purchaseTotals,adminSummary.purchaseTotals);
   assert.deepEqual(ownSummary.refundedAmounts,adminSummary.refundedAmounts);
   assert.doesNotMatch(JSON.stringify(ownSummary),/PRIVATE WEBSITE NOTE|internal_notes|notesUpdated/);
   assert.equal((await fetch(base+'/account/summary')).status,401);
   for(const suffix of ['/summary','/orders',`/orders/${orderIds[0]}`])assert.equal((await fetch(base+`/admin/customers/${buyerId}${suffix}`,{headers:customerHeaders})).status,401);
   assert.equal((await fetch(base+`/account/orders/${orderIds[0]}`,{headers:customerHeaders})).status,404);
  });
  await t.test('missing/invalid IDs and unauthenticated access fail without invented data',async()=>{
   for(const suffix of ['/summary','/orders']) {
    assert.equal((await fetch(base+`/admin/customers/${buyerId}${suffix}`)).status,401);
    assert.equal((await fetch(base+`/admin/customers/not-a-uuid${suffix}`,{headers})).status,422);
    assert.equal((await fetch(base+`/admin/customers/${randomUUID()}${suffix}`,{headers})).status,404);
   }
  });
 }finally{
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}if(pool)await pool.end();
  if(!/^essra_customer_profile_test_[a-f0-9]{32}$/.test(dbName))throw Error('Unsafe local test database name');await root.query(`DROP DATABASE \`${dbName}\``);await root.end();
 }
});
