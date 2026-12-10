import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { digest,hashPassword } from '../src/security.js';
import {otpDigest} from '../src/signupVerification.js';

test('signup commits the user and first session together and rolls both back on failure', async t => {
  const config=loadConfig({NODE_ENV:'test',DB_NAME:'essra_test',DB_USER:'test',DB_PASSWORD:'test',CORS_ORIGINS:'http://localhost:5173',OTP_SECRET:'x'.repeat(64)});
  let failSession=true, stagedUser, stagedSession, storedUser, storedSession, rollbacks=0;
  const challengeId='11111111-1111-4111-8111-111111111111';
  const pending={id:challengeId,name:'Transaction Test',email:'transaction@example.invalid',username:'test-user',phone:'+4915112345678',password_hash:await hashPassword('test-password-with-12-characters'),mail_status:"accepted",otp_hash:otpDigest(config.OTP_SECRET,challengeId,'123456'),expires_at:new Date(Date.now()+600000),attempts:0};
  const connection={
    async beginTransaction(){stagedUser=null;stagedSession=null;},
    async execute(sql,values){
      if(sql.startsWith('SELECT id,active FROM users'))return [[{id:values[0],active:1}]];
      if(sql.startsWith('SELECT * FROM signup_verifications'))return [[pending]];
      if(sql.startsWith('INSERT INTO users'))stagedUser=values;
      if(sql.startsWith('INSERT INTO sessions')){if(failSession)throw Object.assign(new Error('Simulated failure'),{code:'TEST_SESSION_FAILURE'});stagedSession=values;}
      return [[]];
    },
    async commit(){storedUser=stagedUser;storedSession=stagedSession;},
    async rollback(){stagedUser=null;stagedSession=null;rollbacks++;},
    release(){},
  };
  const pool={getConnection:async()=>connection,execute:async()=>{throw Error('Signup must use its transaction connection');}};
  const server=createApp({pool,config,logRequests:false}).listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const url=`http://127.0.0.1:${server.address().port}/api/v1/auth/signup/verify`;
  const input={name:'Transaction Test',phone:'+4915112345678',email:'transaction@example.invalid',password:'test-password-with-12-characters',confirmPassword:'test-password-with-12-characters'};
  const signup=()=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challengeId,otp:'123456'})});
  const rejected=await signup();assert.equal(rejected.status,500);assert.equal(rejected.headers.get('set-cookie'),null);assert.equal(storedUser,undefined);assert.equal(storedSession,undefined);assert.equal(rollbacks,1);
  failSession=false;
  const accepted=await signup();assert.equal(accepted.status,201);const data=(await accepted.json()).data;
  assert.equal(storedUser[0],data.user.id);assert.equal(storedUser[3],input.email);assert.match(storedUser[5],/^scrypt\$/);assert.notEqual(storedUser[5],input.password);assert.equal(storedSession[1],data.user.id);
  const cookie=accepted.headers.get('set-cookie');assert.match(cookie,/HttpOnly/i);assert.match(cookie,/SameSite=Lax/i);const token=cookie.split(';')[0].split('=')[1];assert.equal(storedSession[0],digest(token));assert.notEqual(storedSession[0],token);
  assert.equal(data.user.password,undefined);assert.equal(data.user.password_hash,undefined);assert.equal(data.user.confirmPassword,undefined);
});
