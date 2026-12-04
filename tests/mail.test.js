import {test} from 'node:test';import assert from 'node:assert/strict';import {createSignupMailer} from '../src/mail.js';
const config={SMTP_HOST:'smtp.example.invalid',SMTP_USER:'sender@example.invalid',SMTP_PASSWORD:'private-mail-password',SMTP_FROM:'sender@example.invalid',OTP_SECRET:'test-only-secret'};
test('mail retries temporary failures, includes the code in email, and never logs secrets',async()=>{
 let calls=0,closed=0;const logs=[],messages=[];const mailer=createSignupMailer(config,{logger:{info:value=>logs.push(value),error:value=>logs.push(value)},transportFactory:async()=>({sendMail:async message=>{messages.push(message);calls++;if(calls===1)throw Object.assign(Error('private-mail-password 123456'),{code:'ETIMEDOUT'});return{accepted:['recipient@example.invalid'],rejected:[],messageId:'safe-message-id'};},close:()=>closed++})});
 const receipt=await mailer.sendSignupCode('recipient@example.invalid','123456');assert.equal(calls,2);assert.equal(closed,2);assert.equal(receipt.messageId,'safe-message-id');assert.match(messages[1].subject,/123456/);assert.match(messages[1].text,/123456/);assert.match(messages[1].html,/123456/);assert.equal(messages[1].to.address,'recipient@example.invalid');assert.doesNotMatch(logs.join(' '),/123456|private-mail-password|recipient@example/);
});
test('permanent SMTP rejection is not reported as successful delivery',async()=>{
 let calls=0;const mailer=createSignupMailer(config,{logger:{info(){},error(){}},transportFactory:async()=>({sendMail:async()=>{calls++;throw Object.assign(Error('denied'),{code:'EAUTH'});},close(){}})});await assert.rejects(mailer.sendSignupCode('recipient@example.invalid','123456'),error=>error.status===503&&error.code==='EMAIL_UNAVAILABLE');assert.equal(calls,1);
});
