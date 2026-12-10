import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { adminRouter } from "../src/routes/admin.routes.js";
import { errorHandler } from "../src/http.js";
import cookieParser from "cookie-parser";
import { adminMiddleware } from "../src/routes/adminAuth.routes.js";

test("admin reads require an allowed account, validate pagination, and expose no credentials", async (t) => {
  const calls = [];
  const pool = {
    execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("FROM admin_sessions"))
        return [
          [{ id: "admin", email: "essrafoods@gmail.com", csrf_token: "csrf" }],
        ];
      if (sql.includes("COUNT(*)")) return [[{ total: 1 }]];
      return [
        [
          {
            id: "customer",
            name: "Customer",
            email: "customer@example.com",
            phone: "123",
            active: 1,
          },
        ],
      ];
    },
  };
  const app = express();
  const config = { adminCookieName: "essra_admin_session" };
  app.use(cookieParser());
  app.use("/admin", adminRouter(pool, config, adminMiddleware(pool, config)));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/admin/customers`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal(calls.length, 0);
  const headers = { Cookie: `essra_admin_session=${"a".repeat(64)}` };
  assert.equal((await fetch(url + "?page=-1", { headers })).status, 422);
  const response = await fetch(
    url + "?search=alice&page=2&pageSize=20&status=Active",
    { headers },
  );
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.items[0].status, "Active");
  assert.equal(data.total, 1);
  assert.equal(data.capabilities.delete, false);
  assert.equal("password_hash" in data.items[0], false);
  const listing = calls.find((call) => call.sql.includes("LIMIT 20 OFFSET 20"));
  assert.deepEqual(listing.params, ["alice", "alice", "alice", "alice", 1]);
});

 test("admin orders read existing records with safe filters and pagination", async (t) => {
  const calls = [];
  const pool = { execute: async (sql, params) => {
    calls.push({sql, params});
    if (sql.includes('FROM admin_sessions')) return [[{id:'admin',email:'essrafoods@gmail.com',csrf_token:'csrf'}]];
    if (sql.includes('COUNT(*)')) return [[{total:1}]];
    if (sql.includes('DISTINCT status')) return [[{status:'pending'}]];
    return [[{id:'order-uuid',order_number:'ESSRA-001',customer:'Customer',total:'49.90',currency:'EUR',status:'pending',created_at:'2026-12-09T00:00:00.000Z'}]];
  }};
  const config = {adminCookieName:'essra_admin_session'};
  const app = express();
  app.use(cookieParser());
  app.use('/admin',adminRouter(pool,config,adminMiddleware(pool,config)));
  app.use(errorHandler);
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url = `http://127.0.0.1:${server.address().port}/admin/orders`;
  assert.equal((await fetch(url)).status,401);
  assert.equal(calls.length,0);
  const headers = {Cookie:`essra_admin_session=${'a'.repeat(64)}`};
  assert.equal((await fetch(url+'?pageSize=101',{headers})).status,422);
  const response=await fetch(url+'?page=2&pageSize=20&search=ESSRA&status=pending',{headers});
  assert.equal(response.status,200);
  const {data}=await response.json();
  assert.equal(data.items[0].number,'ESSRA-001');
  assert.equal(data.items[0].total,49.9);
  assert.equal(data.items[0].currency,'EUR');
  assert.equal(data.total,1);
  assert.deepEqual(data.statuses,['pending']);
  assert.equal(data.capabilities.update,false);
  assert.deepEqual(calls.find(call=>call.sql.includes('LIMIT 20 OFFSET 20')).params,['ESSRA','ESSRA','ESSRA','pending']);
});

test('admin order view fetches private delivery details only behind admin authentication', async t => {
  const calls=[];
  const pool={execute:async(sql,params)=>{
    calls.push({sql,params});
    if(sql.includes('FROM admin_sessions'))return [[{id:'admin',email:'essrafoods@gmail.com',csrf_token:'csrf'}]];
    if(sql.includes('FROM account_order_items'))return [[{id:'line',product_name:'Samba Rava',quantity:2,unit_price:'199.00',line_total:'398.00'}]];
    return [[{id:params[0],order_number:'ESSRA-123',customer:'Customer',email:'customer@example.invalid',status:'pending',currency:'INR',total:'398.00',subtotal:'398.00',payment_method:'cash_on_delivery',payment_status:'unpaid',shipping_address:JSON.stringify({recipient:'Customer',line1:'Example street'})}]];
  }};
  const config={adminCookieName:'essra_admin_session'};
  const app=express();app.use(cookieParser());app.use('/admin',adminRouter(pool,config,adminMiddleware(pool,config)));app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>{server.closeAllConnections();server.close();});
  const id='11111111-1111-4111-8111-111111111111';
  const url=`http://127.0.0.1:${server.address().port}/admin/orders/${id}`;
  assert.equal((await fetch(url)).status,401);assert.equal(calls.length,0);
  const headers={Cookie:`essra_admin_session=${'a'.repeat(64)}`};
  assert.equal((await fetch(url.replace(id,'invalid'),{headers})).status,422);
  const response=await fetch(url,{headers});assert.equal(response.status,200);
  const {data}=await response.json();assert.equal(data.invoiceNumber,'INV-ESSRA-123');
  assert.equal(data.paymentMethod,'cash_on_delivery');assert.equal(data.shippingAddress.line1,'Example street');
  assert.equal(data.items[0].lineTotal,398);assert.equal(data.tax,null);
  assert.deepEqual(calls.find(call=>call.sql.includes('WHERE o.id=?')).params,[id]);
});
