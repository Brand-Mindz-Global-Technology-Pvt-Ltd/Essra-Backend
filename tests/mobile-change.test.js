import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mobileChangeRouter } from "../src/routes/mobileChange.routes.js";
import { errorHandler } from "../src/http.js";
test("unconfigured SMS fails closed without database writes or pretending to send a code", async (t) => {
  let writes = 0;
  const app = express();
  app.use(express.json());
  app.use(
    "/mobile",
    mobileChangeRouter(
      {
        execute: async () => {
          writes++;
          throw Error("unexpected");
        },
      },
      {},
    ),
  );
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = "http://127.0.0.1:" + server.address().port + "/mobile";
  const capabilities = await fetch(base + "/capabilities");
  assert.equal((await capabilities.json()).data.available, false);
  for (const path of ["/start", "/verify", "/resend"]) {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, "SMS_NOT_CONFIGURED");
  }
  assert.equal(writes, 0);
});

test('Google mobile reauthentication requires the linked subject and a fresh validated token',async t=>{
 const now=Math.floor(Date.now()/1000),sent=[];let claims={iss:'https://accounts.google.com',aud:'local-client',sub:'wrong-sub',email:'owner@example.invalid',email_verified:true,iat:now,exp:now+3600};
 const user={phone:'+4915112345678',password_hash:null,google_sub:'linked-sub'};
 const execute=async sql=>{
  if(sql.startsWith('SELECT password_hash')||sql.startsWith('SELECT phone,password_hash'))return [[user]];
  if(sql.startsWith('SELECT id,active'))return [[{id:'customer',active:true}]];
  if(sql.startsWith('SELECT token_hash'))return [[{token_hash:'a'.repeat(64),csrf_token:'csrf'}]];
  return [[]];
 };
 const pool={execute,getConnection:async()=>({execute,beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){}})};
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user={id:'customer',token_hash:'a'.repeat(64)};next();});app.use('/mobile',mobileChangeRouter(pool,{OTP_SECRET:'isolated-only-secret',GOOGLE_CLIENT_ID:'local-client'},{configured:true,sendCode:async input=>sent.push(input)},async()=>claims));app.use(errorHandler);
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>{server.closeAllConnections();server.close();});
 const start=()=>fetch('http://127.0.0.1:'+server.address().port+'/mobile/start',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':'csrf'},body:JSON.stringify({phone:'+4915112345680',credential:'fixture-token'})});
 assert.equal((await start()).status,401);claims={...claims,sub:'linked-sub',iat:now-600};assert.equal((await start()).status,401);assert.equal(sent.length,0);claims={...claims,iat:now};assert.equal((await start()).status,202);assert.equal(sent.length,1);assert.equal(sent[0].to,'+4915112345680');assert.match(sent[0].code,/^\d{6}$/);
});
