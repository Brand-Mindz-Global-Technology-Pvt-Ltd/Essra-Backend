import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { adminRouter } from "../src/routes/admin.routes.js";
import { errorHandler } from "../src/http.js";

test("admin reads require an allowed account, validate pagination, and expose no credentials", async (t) => {
  const calls = [];
  const pool = { execute: async (sql, params) => {
    calls.push({sql, params});
    if(sql.includes('COUNT(*)')) return [[{total: 1}]];
    return [[{id:'customer',name:'Customer',email:'customer@example.com',phone:'123',active:1}]];
  }};
  const app=express();
  app.use('/admin',adminRouter(pool,{adminEmails:['admin@example.com']},(req,res,next)=>{
    req.user={email:req.get('Test-User') || 'customer@example.com'};next();
  }));
  app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}/admin/customers`;
  assert.equal((await fetch(url)).status,403);
  assert.equal(calls.length,0);
  const headers={'Test-User':'admin@example.com'};
  assert.equal((await fetch(url+'?page=-1',{headers})).status,422);
  const response=await fetch(url+'?search=alice&page=2&pageSize=20&status=Active',{headers});
  assert.equal(response.status,200);
  const {data}=await response.json();
  assert.equal(data.items[0].status,'Active');
  assert.equal(data.total,1);
  assert.equal(data.capabilities.delete,false);
  assert.equal('password_hash' in data.items[0],false);
  assert.deepEqual(calls[1].params,['alice','alice','alice',1]);
  assert.match(calls[1].sql,/LIMIT 20 OFFSET 20/);
});
