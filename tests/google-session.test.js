import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { authRouter, authMiddleware } from '../src/routes/auth.routes.js';
import { errorHandler } from '../src/http.js';

test('verified Gmail links the existing verified customer and creates a usable session', async (t) => {
  const user = { id: 'customer-id', name: 'Existing Customer', email: 'customer@gmail.com', username: 'customer', phone: '+4915112345678', password_hash: 'retained-password-hash', email_verified_at: new Date(), active: 1, google_sub: null };
  let payload = { iss:'https://accounts.google.com',aud:'web-client.apps.googleusercontent.com',iat:Math.floor(Date.now()/1000)-10,exp:Math.floor(Date.now()/1000)+3600,email: user.email, email_verified: true, sub: 'verified-google-sub' }, session, writes = 0;
  const execute = async (sql, params = []) => {
    assert.doesNotMatch(sql, /INSERT INTO users|admin/);
    if(sql.startsWith('SELECT id,active FROM users'))return [[user]];
    if (sql.includes('FROM users WHERE google_sub')) return [user.google_sub === params[0] ? [user] : []];
    if (sql.includes('FROM users WHERE email')) return [user.email === params[0] ? [user] : []];
    if (sql.startsWith('UPDATE users SET google_sub')) { user.google_sub = params[0]; writes++; }
    if (sql.startsWith('INSERT INTO sessions')) { session = { token_hash: params[0], user_id: params[1], csrf_token: params[2] }; writes++; }
    if (sql.includes('FROM sessions s JOIN users')) return [session?.token_hash === params[0] ? [{ ...user, ...session }] : []];
    return [[]];
  };
  const connection = { execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  const pool = { execute, getConnection: async () => connection };
  const config = { GOOGLE_CLIENT_ID: 'web-client.apps.googleusercontent.com', cookieName: '__Host-essra_session', production: true, SESSION_DAYS: 7, localBrowserOrigins:['http://127.0.0.1:5173'] };
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/auth', authRouter(pool, config, authMiddleware(pool, config), {}, { verifyGoogleToken: async () => payload }));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/auth`;
  const login = (origin) => fetch(`${base}/google`, { method: 'POST', headers: { 'Content-Type': 'application/json',...(origin?{Origin:origin}:{}) }, body: JSON.stringify({ credential: 'test-only-token' }) });
  const response = await login();
  assert.equal(response.status, 200);
  const data = (await response.json()).data;
  assert.equal(data.user.id, user.id);
  assert.equal(data.user.phone, user.phone);
  assert.equal(data.user.password_hash, undefined);
  assert.equal(user.password_hash, 'retained-password-hash');
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /__Host-essra_session=/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  const me = await fetch(`${base}/me`, { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).data.user.id, user.id);
  const localResponse=await login('http://127.0.0.1:5173');
  assert.equal(localResponse.status,200);
  const localCookie=localResponse.headers.get('set-cookie');
  assert.match(localCookie,/^__Host-essra_local_session=/);
  for(const protection of ['HttpOnly','Secure','SameSite=None','Partitioned'])assert.ok(localCookie.includes(protection),protection);
  const localHeaders={Origin:'http://127.0.0.1:5173',Cookie:localCookie.split(';')[0]};
  assert.equal((await fetch(`${base}/me`,{headers:localHeaders})).status,200);
  assert.equal((await fetch(`${base}/me`,{headers:{Cookie:localCookie.split(';')[0]}})).status,401);
  for (const scenario of ['third-party', 'unverified-local', 'different-google', 'unverified-google']) {
    user.google_sub = scenario === 'different-google' ? 'other-google-sub' : null;
    user.email = scenario === 'third-party' ? 'customer@example.com' : 'customer@gmail.com';
    user.email_verified_at = scenario === 'unverified-local' ? null : new Date();
    payload = { ...payload, email: user.email, email_verified: scenario !== 'unverified-google' };
    const before = writes;
    const rejected = await login();
    assert.equal(rejected.status, scenario === 'unverified-google' ? 401 : 409, scenario);
    assert.equal(rejected.headers.get('set-cookie'), null);
    assert.equal(writes, before);
  }
});
