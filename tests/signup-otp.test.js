import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSignupVerification,otpDigest} from '../src/signupVerification.js';
const secret='unit-test-only-otp-secret-1234567890';
const id='11111111-1111-4111-8111-111111111111';

test('OTP is keyed, expires, counts wrong guesses, locks after five, and consumes only on success',async()=>{
 const row={id,email:'otp@example.invalid',name:'OTP User',phone:'+4915112345678',username:'otp-user',password_hash:'scrypt$stored-password-hash',mail_status:"accepted",otp_hash:otpDigest(secret,id,'123456'),attempts:0,expires_at:new Date(Date.now()+600000)};
 const calls=[];let removed=false;
 const connection={execute:async(sql,values)=>{calls.push({sql,values});if(sql.startsWith('SELECT id FROM users'))return [[]];if(sql.startsWith('SELECT'))return removed?[[]]:[[row]];if(sql.startsWith('UPDATE signup_verifications SET attempts'))row.attempts++;if(sql.startsWith('DELETE'))removed=true;return [[]];}};
 const verification=createSignupVerification({}, {OTP_SECRET:secret},{configured:true});
 assert.notEqual(otpDigest(secret,id,'123456'),otpDigest('a-different-secret',id,'123456'));assert.notEqual(row.otp_hash,'123456');
 for(let i=0;i<5;i++)assert.equal((await verification.consume(connection,{challengeId:id,otp:'000000'},{})).status,400);
 assert.equal(row.attempts,5);assert.equal((await verification.consume(connection,{challengeId:id,otp:'123456'},{})).status,429);assert.equal(calls.some(call=>call.sql.startsWith('INSERT')),false);
 row.attempts=0;row.expires_at=new Date(Date.now()-1000);assert.equal((await verification.consume(connection,{challengeId:id,otp:'123456'},{})).status,410);
 row.expires_at=new Date(Date.now()+600000);const user={id:'new-user'};assert.equal(await verification.consume(connection,{challengeId:id,otp:'123456'},user),null);assert.equal(user.email,row.email);assert.equal(removed,true);assert.equal((await verification.consume(connection,{challengeId:id,otp:'123456'},{})).status,410);
 assert.ok(calls.find(call=>call.sql.startsWith('INSERT INTO users')).sql.includes('email_verified_at'));
});

test('signup/resend throttles mail and never returns or persists a raw OTP',async()=>{
 let row=null, mailedCode, sends=0;
 const connection={beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release(){},execute:async(sql,values)=>{
  if(sql.startsWith('SELECT id FROM users'))return [[]];
  if(sql.startsWith('SELECT * FROM signup_verifications'))return [row?[row]:[]];
  if(sql.startsWith('INSERT INTO signup_verifications'))row={id:values[0],email:values[1],name:values[2],phone:values[3],username:values[4],password_hash:values[5],otp_hash:values[6],attempts:0,expires_at:values[7],last_sent_at:values[8],send_window_start:values[9],send_count:values[10]};
  if(sql.startsWith('UPDATE signup_verifications SET otp_hash'))Object.assign(row,{otp_hash:values[0],attempts:0,expires_at:values[1],last_sent_at:values[2],send_window_start:values[3],send_count:values[4]});
  return [[]];
 }};
 const pool={getConnection:async()=>connection,execute:connection.execute};
 const mailer={configured:true,sendSignupCode:async(email,code)=>{assert.equal(email,'otp@example.invalid');mailedCode=code;sends++;}};
 const api=createSignupVerification(pool,{OTP_SECRET:secret},mailer);
 const input={name:'OTP User',phone:'+4915112345678',email:'otp@example.invalid',password:'a-long-test-password'};
 const result=await api.start(input);assert.equal(result.verificationRequired,true);assert.equal(result.otp,undefined);assert.match(mailedCode,/^[0-9]{6}$/);assert.equal(row.otp_hash,otpDigest(secret,row.id,mailedCode));assert.match(row.password_hash,/^scrypt\$/);
 await assert.rejects(api.resend(row.id),error=>error.status===429);assert.equal(sends,1);
 const oldHash=row.otp_hash;row.last_sent_at=new Date(Date.now()-61000);await api.resend(row.id);assert.equal(sends,2);assert.notEqual(row.otp_hash,oldHash);
 row.last_sent_at=new Date(Date.now()-61000);row.send_count=5;await assert.rejects(api.resend(row.id),error=>error.status===429);
 const disabled=createSignupVerification(pool,{OTP_SECRET:secret},{configured:false});await assert.rejects(disabled.start(input),error=>error.status===503);
});
