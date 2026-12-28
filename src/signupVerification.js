import { createHmac,randomInt,randomUUID } from "node:crypto";
import { transaction } from "./db.js";
import { hashPassword,newToken,safeEqual } from "./security.js";
import { customerRegistrationFor } from './customerRegistration.js';
import { normalizedOrFail } from './customerValidation.js';
import { fail } from "./http.js";

export const otpDigest=(secret,id,code)=>createHmac("sha256",secret).update(`${id}:${code}`).digest("hex");
const code=()=>String(randomInt(0,1000000)).padStart(6,"0");
const challenge=row=>({verificationRequired:true,challengeId:row.id,email:row.email,expiresAt:new Date(row.expires_at).toISOString(),resendAfterSeconds:60});

export function createSignupVerification(pool,config,mailer){
  function ready(){if(!mailer.configured || !config.OTP_SECRET)fail(503,"EMAIL_NOT_CONFIGURED","Email verification is temporarily unavailable. Please try again later.");}
  async function deliver(row,otp){
    try{
      const receipt=await mailer.sendSignupCode(row.email,otp);
      await pool.execute("UPDATE signup_verifications SET mail_status='accepted',mail_message_id=?,mail_accepted_at=UTC_TIMESTAMP() WHERE id=? AND otp_hash=?",[receipt?.messageId||null,row.id,row.otp_hash]);
    }catch(error){
      await pool.execute("UPDATE signup_verifications SET mail_status='failed',mail_message_id=NULL,mail_accepted_at=NULL,expires_at=UTC_TIMESTAMP() WHERE id=? AND otp_hash=?",[row.id,row.otp_hash]);
      throw error;
    }
  }
  return {
    async start(input){
      ready();
      const normalized=normalizedOrFail(input.phone,input.phoneCountry);
      input={...input,phone:normalized.number};
      const id=randomUUID(),otp=code(),now=new Date(),expires=new Date(now.getTime()+600000),hash=await hashPassword(input.password);
      const otpHash=otpDigest(config.OTP_SECRET,id,otp),username=input.username||`essra_${newToken().slice(0,12)}`;
      await transaction(pool,async connection=>{
        const [users]=await connection.execute("SELECT id,email,username,phone_e164,registration_source,password_hash,google_sub,active FROM users WHERE email=? OR username=? OR phone_e164=? FOR UPDATE",[input.email,username,normalized.number]);
        const candidate=users.find(user=>user.email===input.email&&user.phone_e164===normalized.number&&user.registration_source==='Admin'&&user.active&&!user.username&&!user.password_hash&&!user.google_sub);
        // Public initiation does not disclose which customer identities exist.
        // Every syntactically valid request must prove email ownership first.
        // Conflicting records can never be merged by this path.
        input.linkUserId=candidate&&users.every(user=>user.id===candidate.id)?candidate.id:null;
        const [rows]=await connection.execute("SELECT * FROM signup_verifications WHERE email=? FOR UPDATE",[input.email]);
        const old=rows[0],sameWindow=old && now-new Date(old.send_window_start)<3600000;
        if(old && now-new Date(old.last_sent_at)<60000)fail(429,"OTP_COOLDOWN","Please wait 60 seconds before requesting another code.");
        if(sameWindow && old.send_count>=5)fail(429,"OTP_SEND_LIMIT","Too many verification emails. Please try again in an hour.");
        if(old)await connection.execute("DELETE FROM signup_verifications WHERE id=?",[old.id]);
        await connection.execute("INSERT INTO signup_verifications(id,email,name,phone,username,password_hash,otp_hash,attempts,expires_at,last_sent_at,send_window_start,send_count,link_user_id,consent_at,consent_version) VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?,?,?)",[id,input.email,input.name,input.phone,username,hash,otpHash,expires,now,sameWindow?old.send_window_start:now,sameWindow?old.send_count+1:1,input.linkUserId,input.consentAccepted===true?now:null,input.consentAccepted===true?"terms-privacy-2026-12":null]);
      });
      const row={id,email:input.email,otp_hash:otpHash,expires_at:expires};await deliver(row,otp);return challenge(row);
    },
    async resend(id){
      ready();let otp=code();const now=new Date(),expires=new Date(now.getTime()+600000);let row;
      await transaction(pool,async connection=>{
        const [rows]=await connection.execute("SELECT * FROM signup_verifications WHERE id=? FOR UPDATE",[id]);row=rows[0];
        if(!row)fail(410,"OTP_EXPIRED","Please start signup again.");
        if(now-new Date(row.last_sent_at)<60000)fail(429,"OTP_COOLDOWN","Please wait 60 seconds before requesting another code.");
        const sameWindow=now-new Date(row.send_window_start)<3600000;
        if(sameWindow && row.send_count>=5)fail(429,"OTP_SEND_LIMIT","Too many verification emails. Please try again in an hour.");
        while(safeEqual(row.otp_hash,otpDigest(config.OTP_SECRET,id,otp)))otp=code();
        row={...row,otp_hash:otpDigest(config.OTP_SECRET,id,otp),expires_at:expires};
        await connection.execute("UPDATE signup_verifications SET otp_hash=?,attempts=0,expires_at=?,last_sent_at=?,send_window_start=?,send_count=?,mail_status='pending',mail_message_id=NULL,mail_accepted_at=NULL WHERE id=?",[row.otp_hash,expires,now,sameWindow?row.send_window_start:now,sameWindow?row.send_count+1:1,id]);
      });
      await deliver(row,otp);return challenge(row);
    },
    async consume(connection,{challengeId,otp},user){
      if(!config.OTP_SECRET)fail(503,"EMAIL_NOT_CONFIGURED","Email verification is temporarily unavailable.");
      const [rows]=await connection.execute("SELECT * FROM signup_verifications WHERE id=? FOR UPDATE",[challengeId]);
      const row=rows[0];
      if(!row || new Date(row.expires_at)<=new Date())return {status:410,code:"OTP_EXPIRED",message:"Your verification code has expired. Request a new code."};
      if(row.mail_status!=="accepted")return {status:410,code:"OTP_NOT_SENT",message:"This code was not sent successfully. Request a new code."};
      if(row.attempts>=5)return {status:429,code:"OTP_ATTEMPTS",message:"Too many incorrect codes. Request a new code."};
      if(!safeEqual(row.otp_hash,otpDigest(config.OTP_SECRET,challengeId,otp))){
        await connection.execute("UPDATE signup_verifications SET attempts=attempts+1 WHERE id=?",[challengeId]);
        return {status:400,code:"OTP_INVALID",message:"The verification code is incorrect."};
      }
      const normalized=normalizedOrFail(row.phone);
      if(row.link_user_id) {
        const [matches]=await connection.execute('SELECT * FROM users WHERE id=? FOR UPDATE',[row.link_user_id]);
        const existing=matches[0];
        if(!existing||!existing.active||existing.registration_source!=='Admin'||existing.email!==row.email||existing.phone_e164!==normalized.number||existing.username||existing.password_hash||existing.google_sub)return {status:409,code:'LINK_CHANGED',message:'The customer record changed. Restart verification or contact support.'};
        await connection.execute('UPDATE users SET username=?,password_hash=?,email_verified_at=UTC_TIMESTAMP(),updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?',[row.username,row.password_hash,existing.id]);
        Object.assign(user,{id:existing.id,name:existing.name,email:existing.email,username:row.username,phone:existing.phone});
      } else {
        const [conflicts]=await connection.execute('SELECT id FROM users WHERE email=? OR username=? OR phone_e164=? FOR UPDATE',[row.email,row.username,normalized.number]);
        if(conflicts.length){await connection.execute('DELETE FROM signup_verifications WHERE id=?',[challengeId]);return {status:409,code:'REGISTRATION_UNAVAILABLE',message:'These details cannot be used for a new account. Please sign in or contact support.'};}
        Object.assign(user,{name:row.name,email:row.email,username:row.username,phone:normalized.number});
        await connection.execute("INSERT INTO users(id,name,username,email,phone,password_hash,email_verified_at,registration_source,customer_type,phone_e164,phone_country) VALUES(?,?,?,?,?,?,UTC_TIMESTAMP(),?,?,?,?)",[user.id,row.name,row.username,row.email,normalized.number,row.password_hash,customerRegistrationFor('website').registrationSource,customerRegistrationFor('website').customerType,normalized.number,normalized.country]);
      }
      if(row.consent_at&&row.consent_version)await connection.execute("INSERT INTO customer_consents(id,user_id,policy_version,accepted_at,method) VALUES(?,?,?,?,'EmailOTP')",[randomUUID(),user.id,row.consent_version,row.consent_at]);
      await connection.execute("DELETE FROM signup_verifications WHERE id=?",[challengeId]);
      return null;
    },
  };
}
