import {test} from 'node:test';import assert from 'node:assert/strict';import {createSignupMailer} from '../src/mail.js';
const config={SMTP_HOST:'smtp.example.invalid',SMTP_USER:'sender@example.invalid',SMTP_PASSWORD:'private-mail-password',SMTP_FROM:'sender@example.invalid',OTP_SECRET:'test-only-secret'};
test('mail retries temporary failures, includes the code in email, and never logs secrets',async()=>{
 let calls=0,closed=0;const logs=[],messages=[];const mailer=createSignupMailer(config,{logger:{info:value=>logs.push(value),error:value=>logs.push(value)},transportFactory:async()=>({sendMail:async message=>{messages.push(message);calls++;if(calls===1)throw Object.assign(Error('private-mail-password 123456'),{code:'ETIMEDOUT'});return{accepted:['recipient@example.invalid'],rejected:[],messageId:'safe-message-id'};},close:()=>closed++})});
 const receipt=await mailer.sendSignupCode('recipient@example.invalid','123456');assert.equal(calls,2);assert.equal(closed,2);assert.equal(receipt.messageId,'safe-message-id');assert.match(messages[1].subject,/123456/);assert.match(messages[1].text,/123456/);assert.match(messages[1].html,/123456/);assert.equal(messages[1].to.address,'recipient@example.invalid');assert.doesNotMatch(logs.join(' '),/123456|private-mail-password|recipient@example/);
});
test('permanent SMTP rejection is not reported as successful delivery',async()=>{
 let calls=0;const mailer=createSignupMailer(config,{logger:{info(){},error(){}},transportFactory:async()=>({sendMail:async()=>{calls++;throw Object.assign(Error('denied'),{code:'EAUTH'});},close(){}})});await assert.rejects(mailer.sendSignupCode('recipient@example.invalid','123456'),error=>error.status===503&&error.code==='EMAIL_UNAVAILABLE');assert.equal(calls,1);
});


test('Google linking emails use the same absolute UTC expiry for initial, short-lived and resent codes', async () => {
 const messages=[];
 const mailer=createSignupMailer(config,{logger:{info(){},error(){}},transportFactory:()=>({sendMail:async message=>{messages.push(message);return {accepted:['recipient@example.invalid'],rejected:[]};},close(){}})});
 const expiry=new Date('2026-12-11T10:02:00.000Z');
 // The timestamp remains truthful even if delivery occurs after expiry.
 for(const code of ['123456','234567','345678']) await mailer.sendSignupCode('recipient@example.invalid',code,{purpose:'google-link',expiresAt:expiry.toISOString()});
 for(const message of messages){
  for(const body of [message.text,message.html]){
   assert.match(body,/expires at 2026-12-11 10:02:00 UTC/);
   assert.match(body,/Resending does not extend the original expiry/);
   assert.match(body,/If that time has passed, choose Google sign-in again/);
   assert.doesNotMatch(body,/expires in|10 minutes/);
  }
  assert.equal(message.to.address,'recipient@example.invalid');
 }
 for(const expiresAt of [undefined,'invalid']){
  await mailer.sendSignupCode('recipient@example.invalid','456789',{purpose:'google-link',expiresAt});
  for(const body of [messages.at(-1).text,messages.at(-1).html]){
   assert.match(body,/original verification expiry/);assert.match(body,/Resending does not extend/);assert.doesNotMatch(body,/Invalid Date|10 minutes/);
  }
 }
 // Unrelated registration/admin email wording remains unchanged.
 for(const purpose of ['signup','admin-login']){
  await mailer.sendSignupCode('recipient@example.invalid','567890',{purpose});
  assert.match(messages.at(-1).text,/It expires in 10 minutes/);
  assert.match(messages.at(-1).html,/expires in <strong>10 minutes/);
 }
});
