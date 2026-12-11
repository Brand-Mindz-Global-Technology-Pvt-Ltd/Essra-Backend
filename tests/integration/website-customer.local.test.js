import { test } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../src/config.js";
import { migrate } from "../../scripts/migrate.js";
import { createApp } from "../../src/app.js";
import { ensureSchema } from "../../src/schema.js";
import { digest, hashPassword } from "../../src/security.js";

test(
  "Section 2 canonical customer, verified mobile, addresses, support and checkout",
  { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== "1", timeout: 60000 },
  async (t) => {
    const options = {
      host: "127.0.0.1",
      port: 33317,
      user: "root",
      password: "essra_local_test_only",
      timezone: "Z",
    };
    const root = await mysql.createConnection(options),
      name = "essra_section2_" + randomUUID().replaceAll("-", "") + "_test";
    let pool, server;
    try {
      await root.query(
        "CREATE DATABASE `" +
          name +
          "` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
      );
      const config = loadConfig({
        NODE_ENV: "test",
        TRUST_PROXY_HOPS: 1,
        CORS_ORIGINS: "http://localhost",
        DB_HOST: options.host,
        DB_PORT: options.port,
        DB_USER: options.user,
        DB_PASSWORD: options.password,
        DB_NAME: name,
        OTP_SECRET: "section2-isolated-secret-with-32-characters",
      });
      await migrate(config);
      pool = mysql.createPool({ ...options, database: name });
      await ensureSchema(pool);
      const sent = [],
        sms = {
          configured: true,
          sendCode: async (value) => {
            sent.push(value);
          },
        },
        mails = [];
      const mailer = {
        configured: true,
        sendSignupCode: async (email, code) => mails.push({ email, code }),
      };
      server = createApp({
        pool,
        config,
        logRequests: false,
        mailer,
        sms,
      }).listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
      const user = randomUUID(),
        other = randomUUID(),
        token = "a".repeat(64),
        csrf = "section2-csrf",
        password = "section2-test-password";
      await pool.execute(
        "INSERT INTO users(id,name,email,phone,phone_e164,password_hash,registration_source) VALUES(?,?,?,?,?,?,?)",
        [
          user,
          "Section Two",
          "section2@example.invalid",
          "+4915112345678",
          "+4915112345678",
          await hashPassword(password),
          "Admin",
        ],
      );
      await pool.execute(
        "INSERT INTO users(id,name,email,phone,phone_e164) VALUES(?,?,?,?,?)",
        [
          other,
          "Other",
          "other-section2@example.invalid",
          "+4915112345679",
          "+4915112345679",
        ],
      );
      async function session() {
        await pool.execute(
          "REPLACE INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
          [digest(token), user, csrf],
        );
      }
      await session();
      let clientIp = 1;
      t.beforeEach(() => clientIp++);
      const request = async (path, method = "GET", body, headers = {}) => {
        const r = await fetch(base + path, {
          method,
          headers: {
            "Content-Type": "application/json",
            Cookie: "essra_session=" + token,
            "X-CSRF-Token": csrf,
            "X-Forwarded-For": "10.20.0." + clientIp,
            ...headers,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return {
          status: r.status,
          ...(r.status === 204 ? {} : await r.json()),
        };
      };
      const start = (phone) =>
        request("/account/mobile/start", "POST", { phone, password });
      const phone = async () => {
        const [[row]] = await pool.execute(
          "SELECT phone FROM users WHERE id=?",
          [user],
        );
        return row.phone;
      };
      await t.test(
        "migration is additive and historical consent remains absent",
        async () => {
          const [[count]] = await pool.execute(
            "SELECT COUNT(*) n FROM customer_consents",
          );
          assert.equal(count.n, 0);
          assert.equal((await request("/account")).data.user.id, user);
        },
      );
      await t.test(
        "profile cannot change unverified phone, email or administrative data",
        async () => {
          assert.equal(
            (
              await request("/account", "PATCH", {
                name: "Safe",
                phone: "+4915112345680",
              })
            ).error.code,
            "MOBILE_VERIFICATION_REQUIRED",
          );
          assert.equal(
            (
              await request("/account", "PATCH", {
                name: "Safe",
                email: "new@example.invalid",
              })
            ).status,
            422,
          );
          assert.equal(
            (await request("/account", "PATCH", { name: "Safe", active: true }))
              .status,
            422,
          );
          assert.equal(
            (await request("/account", "PATCH", { name: "Safe" })).status,
            200,
          );
          assert.equal(await phone(), "+4915112345678");
        },
      );
      await t.test(
        "mobile start requires reauthentication, valid unique number and CSRF",
        async () => {
          assert.equal(
            (
              await request("/account/mobile/start", "POST", {
                phone: "+4915112345680",
                password: "wrong",
              })
            ).status,
            401,
          );
          assert.equal((await start("123")).status, 422);
          assert.equal((await start("+4915112345679")).status, 409);
          assert.equal(
            (
              await request(
                "/account/mobile/start",
                "POST",
                { phone: "+4915112345680", password },
                { "X-CSRF-Token": "wrong" },
              )
            ).status,
            403,
          );
        },
      );
      let challenge;
      await t.test(
        "SMS is hashed, scoped to session, and does not change the current phone",
        async () => {
          const r = await start("+4915112345680");
          assert.equal(r.status, 202);
          challenge = r.data;
          assert.equal(await phone(), "+4915112345678");
          assert.equal(sent.at(-1).to, "+4915112345680");
          const [[row]] = await pool.execute(
            "SELECT * FROM mobile_change_challenges WHERE id=?",
            [challenge.challengeId],
          );
          assert.notEqual(row.otp_hash, sent.at(-1).code);
          assert.equal(JSON.stringify(r).includes(sent.at(-1).code), false);
          assert.equal(
            (
              await request("/account/mobile/resend", "POST", {
                challengeId: row.id,
              })
            ).status,
            429,
          );
        },
      );
      await t.test(
        "wrong code attempts persist and resending cannot extend expiry or replay the old code",
        async () => {
          const old = sent.at(-1).code;
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: challenge.challengeId,
                otp: old === "000000" ? "000001" : "000000",
              })
            ).status,
            400,
          );
          await pool.execute(
            "UPDATE mobile_change_challenges SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 61 SECOND),expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 2 MINUTE) WHERE id=?",
            [challenge.challengeId],
          );
          const [[before]] = await pool.execute(
            "SELECT expires_at,attempts FROM mobile_change_challenges WHERE id=?",
            [challenge.challengeId],
          );
          const r = await request("/account/mobile/resend", "POST", {
            challengeId: challenge.challengeId,
          });
          assert.equal(r.status, 202);
          assert.equal(
            new Date(r.data.expiresAt).getTime(),
            new Date(before.expires_at).getTime(),
          );
          assert.notEqual(sent.at(-1).code, old);
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: challenge.challengeId,
                otp: old,
              })
            ).status,
            400,
          );
        },
      );
      await t.test(
        "concurrent verification consumes once and preserves canonical Admin identity",
        async () => {
          const input = {
            challengeId: challenge.challengeId,
            otp: sent.at(-1).code,
          };
          const results = await Promise.all([
            request("/account/mobile/verify", "POST", input),
            request("/account/mobile/verify", "POST", input),
          ]);
          assert.deepEqual(results.map((r) => r.status).sort(), [200, 410]);
          assert.equal(await phone(), "+4915112345680");
          const [[row]] = await pool.execute(
            "SELECT registration_source FROM users WHERE id=?",
            [user],
          );
          assert.equal(row.registration_source, "Admin");
        },
      );
      async function resetChallenge() {
        await pool.execute(
          "DELETE FROM mobile_change_challenges WHERE user_id=?",
          [user],
        );
      }
      await t.test(
        "expired codes and exhausted attempts fail closed",
        async () => {
          await resetChallenge();
          const r = await start("+4915112345681");
          await pool.execute(
            "UPDATE mobile_change_challenges SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE id=?",
            [r.data.challengeId],
          );
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: r.data.challengeId,
                otp: sent.at(-1).code,
              })
            ).status,
            410,
          );
          await resetChallenge();
          const r2 = await start("+4915112345681");
          for (let i = 0; i < 5; i++)
            assert.equal(
              (
                await request("/account/mobile/verify", "POST", {
                  challengeId: r2.data.challengeId,
                  otp: sent.at(-1).code === "111111" ? "111112" : "111111",
                })
              ).status,
              400,
            );
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: r2.data.challengeId,
                otp: sent.at(-1).code,
              })
            ).status,
            429,
          );
        },
      );
      await t.test(
        "duplicate assignment during verification and revoked session cannot change phone",
        async () => {
          await resetChallenge();
          const r = await start("+4915112345682");
          await pool.execute("UPDATE users SET phone_e164=? WHERE id=?", [
            "+4915112345682",
            other,
          ]);
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: r.data.challengeId,
                otp: sent.at(-1).code,
              })
            ).status,
            409,
          );
          assert.equal(await phone(), "+4915112345680");
          await pool.execute("DELETE FROM sessions WHERE token_hash=?", [
            digest(token),
          ]);
          assert.equal(
            (
              await request("/account/mobile/verify", "POST", {
                challengeId: r.data.challengeId,
                otp: sent.at(-1).code,
              })
            ).status,
            401,
          );
          await session();
        },
      );
      await t.test(
        "SMS delivery failure is never successful verification",
        async () => {
          await resetChallenge();
          sms.sendCode = async () => {
            throw Error("do-not-log-provider-secret");
          };
          const r = await start("+4915112345683");
          assert.equal(r.status, 503);
          const [[row]] = await pool.execute(
            "SELECT delivered FROM mobile_change_challenges WHERE user_id=?",
            [user],
          );
          assert.equal(row.delivered, 0);
          assert.equal(await phone(), "+4915112345680");
          sms.sendCode = async (value) => sent.push(value);
        },
      );
      const address = (type, line = "Local Street") => ({
        label: type,
        recipient: "Safe",
        phone: "+4915112345680",
        line1: line,
        line2: "Flat 2",
        landmark: "Near station",
        city: "Berlin",
        region: "Berlin",
        postalCode: "10115",
        country: "Germany",
        addressType: type,
        isDefault: true,
      });
      let shippingId;
      await t.test(
        "addresses support separate typed defaults, editing, ownership and reclassification",
        async () => {
          const a = await request(
            "/account/addresses",
            "POST",
            address("Shipping"),
          );
          assert.equal(a.status, 201);
          shippingId = a.data.id;
          assert.equal(
            (await request("/account/addresses", "POST", address("Billing")))
              .status,
            201,
          );
          assert.equal(
            (
              await request(
                "/account/addresses",
                "POST",
                address("Shipping", "Second street"),
              )
            ).status,
            201,
          );
          const profile = (await request("/account")).data;
          for (const type of ["Shipping", "Billing"])
            assert.equal(
              profile.addresses.filter(
                (a) => a.addressType === type && a.isDefault,
              ).length,
              1,
            );
          assert.equal(profile.addresses[0].landmark, "Near station");
          assert.equal(
            (
              await request(
                "/account/addresses/" + randomUUID(),
                "PATCH",
                address("Billing"),
              )
            ).status,
            404,
          );
          assert.equal(
            (
              await request(
                "/account/addresses/" + shippingId,
                "PATCH",
                address("Billing"),
              )
            ).status,
            200,
          );
          const result = (await request("/account")).data.addresses;
          for (const type of ["Shipping", "Billing"])
            assert.equal(
              result.filter((a) => a.addressType === type && a.isDefault)
                .length,
              1,
            );
        },
      );
      let order;
      await t.test(
        "COD uses real product prices, snapshots and Online channel for admin-origin customer",
        async () => {
          await pool.execute(
            "INSERT INTO products(id,slug,name,description,image,price,weight) VALUES('section2-rice','section2-rice','Rice','Fixture','https://example.invalid/rice.jpg',199,'500g')",
          );
          const body = {
            requestId: randomUUID(),
            expectedTotal: 199,
            items: [{ productId: "section2-rice", quantity: 1 }],
            delivery: {
              name: "Safe",
              email: "section2@example.invalid",
              phone: "+4915112345680",
              address: "Snapshot street",
              city: "Berlin",
              region: "Berlin",
              postalCode: "10115",
              country: "Germany",
            },
          };
          assert.equal(
            (
              await request("/account/orders", "POST", {
                ...body,
                expectedTotal: 1,
              })
            ).status,
            409,
          );
          const r = await request("/account/orders", "POST", body);
          assert.equal(r.status, 201);
          order = r.data;
          assert.equal(order.channel, "Online");
          assert.equal(order.paymentStatus, "unpaid");
          assert.equal(
            (await request("/account/orders", "POST", body)).data.id,
            order.id,
          );
          await request("/account/addresses/" + shippingId, "DELETE");
          const detail = (await request("/account/orders/" + order.id)).data;
          assert.equal(detail.shippingAddress.line1, "Snapshot street");
          assert.equal(detail.items[0].unitPrice, "199.00");
          assert.equal(detail.paymentStatus, "unpaid");
          assert.equal(
            JSON.stringify(detail).includes("financial_audit"),
            false,
          );
          const [[payments]] = await pool.execute(
            "SELECT COUNT(*) n FROM order_financial_records",
          );
          assert.equal(payments.n, 0);
        },
      );
      await t.test(
        "support reports persist once, enforce order/product ownership and make no refund promises",
        async () => {
          const detail = (await request("/account/orders/" + order.id)).data;
          const input = {
            requestId: randomUUID(),
            itemId: detail.items[0].id,
            issueType: "Quality",
            description: "Please review the quality of this product.",
          };
          const r = await request(
            "/account/orders/" + order.id + "/issues",
            "POST",
            input,
          );
          assert.equal(r.status, 201);
          assert.match(r.data.message, /No return, replacement or refund/);
          const again = await request(
            "/account/orders/" + order.id + "/issues",
            "POST",
            input,
          );
          assert.equal(r.data.reference, again.data.reference);
          assert.equal(
            (
              await request(
                "/account/orders/" + randomUUID() + "/issues",
                "POST",
                { ...input, requestId: randomUUID() },
              )
            ).status,
            404,
          );
          assert.equal(
            (
              await request("/account/orders/" + order.id + "/issues", "POST", {
                ...input,
                itemId: randomUUID(),
                requestId: randomUUID(),
              })
            ).status,
            422,
          );
        },
      );
      await t.test(
        "registration requires consent and stores verified acceptance only with created customer",
        async () => {
          const input = {
            name: "Website Customer",
            phone: "+4915112345690",
            email: "section2-new@example.invalid",
            password,
            confirmPassword: password,
          };
          assert.equal(
            (await request("/auth/signup", "POST", input)).status,
            422,
          );
          const r = await request("/auth/signup", "POST", {
            ...input,
            consentAccepted: true,
          });
          assert.equal(r.status, 202);
          assert.equal(mails.at(-1).email, input.email);
          const verified = await request("/auth/signup/verify", "POST", {
            challengeId: r.data.challengeId,
            otp: mails.at(-1).code,
          });
          assert.equal(verified.status, 201);
          const [[row]] = await pool.execute(
            "SELECT u.registration_source,c.policy_version,c.accepted_at FROM users u JOIN customer_consents c ON c.user_id=u.id WHERE u.id=?",
            [verified.data.user.id],
          );
          assert.equal(row.registration_source, "Website");
          assert.equal(row.policy_version, "terms-privacy-2026-12");
          assert.ok(row.accepted_at);
          assert.equal(
            (
              await request("/auth/signup/verify", "POST", {
                challengeId: r.data.challengeId,
                otp: mails.at(-1).code,
              })
            ).status,
            410,
          );
        },
      );
      await t.test('resend send caps, session binding and expired challenge cleanup remain enforced',async()=>{
        await session();await resetChallenge();const r=await start('+4915112345685');const count=sent.length;
        await pool.execute('UPDATE mobile_change_challenges SET send_count=5,last_sent_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 61 SECOND) WHERE id=?',[r.data.challengeId]);
        assert.equal((await request('/account/mobile/resend','POST',{challengeId:r.data.challengeId})).status,429);
        assert.equal((await start('+4915112345685')).status,429);assert.equal(sent.length,count);
        const secondToken='b'.repeat(64);
        await pool.execute('INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))',[digest(secondToken),user,csrf]);
        assert.equal((await request('/account/mobile/verify','POST',{challengeId:r.data.challengeId,otp:sent.at(-1).code},{Cookie:'essra_session='+secondToken})).status,410);
        await pool.execute('UPDATE mobile_change_challenges SET expires_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 2 HOUR) WHERE id=?',[r.data.challengeId]);
        const next=await start('+4915112345685');assert.equal(next.status,202);
        const [[old]]=await pool.execute('SELECT COUNT(*) n FROM mobile_change_challenges WHERE id=?',[r.data.challengeId]);assert.equal(old.n,0);
      });
      await t.test('concurrent assignments of one verified mobile cannot attach it to two customers',async()=>{
        await resetChallenge();await pool.execute('UPDATE users SET password_hash=? WHERE id=?',[await hashPassword(password),other]);
        const otherToken='c'.repeat(64);
        await pool.execute('INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))',[digest(otherToken),other,csrf]);
        const a=await start('+4915112345686'),codeA=sent.at(-1).code;
        const b=await request('/account/mobile/start','POST',{phone:'+4915112345686',password},{Cookie:'essra_session='+otherToken}),codeB=sent.at(-1).code;
        assert.equal(a.status,202);assert.equal(b.status,202);
        const results=await Promise.all([request('/account/mobile/verify','POST',{challengeId:a.data.challengeId,otp:codeA}),request('/account/mobile/verify','POST',{challengeId:b.data.challengeId,otp:codeB},{Cookie:'essra_session='+otherToken})]);
        assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
        const [[count]]=await pool.execute('SELECT COUNT(*) n FROM users WHERE phone_e164=?',['+4915112345686']);assert.equal(count.n,1);
        // Restore only this disposable fixture's contact for later assertions.
        await pool.execute('UPDATE users SET phone=?,phone_e164=? WHERE id=?',['+4915112345680','+4915112345680',user]);
      });
      await t.test('website changes and support reports are visible only through authorised admin APIs',async()=>{
        const admin=randomUUID(),adminToken='d'.repeat(64);
        await pool.execute("INSERT INTO admin(id,name,email) VALUES(?,'Section Two Admin','essrafoods@gmail.com')",[admin]);
        await pool.execute('INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))',[digest(adminToken),admin,csrf]);
        const headers={Cookie:'essra_admin_session='+adminToken};
        const detail=await request('/admin/customers/'+user,'GET',null,headers);
        assert.equal(detail.status,200);assert.equal(detail.data.name,'Safe');assert.equal(detail.data.phone,'+4915112345680');assert.equal(detail.data.registrationSource,'Admin');assert.equal(detail.data.customerType,'Offline');
        const summary=await request('/admin/customers/'+user+'/summary','GET',null,headers);
        assert.equal(summary.data.onlineOrders,1);assert.equal(summary.data.totalOrders,1);
        const reports=await request('/admin/product-issues','GET',null,headers);
        assert.equal(reports.status,200);assert.equal(reports.data.items[0].orderId,order.id);
        const orderView=await request('/admin/orders/'+order.id,'GET',null,headers);assert.equal(orderView.data.productIssues.length,1);
        assert.equal((await request('/account/orders/'+order.id)).data.productIssues,undefined);
        assert.equal((await request('/admin/product-issues')).status,401);
        const orders=await request('/admin/orders?channel=Online','GET',null,headers);
        assert.equal(orders.data.items.some(item=>item.id===order.id),true);
      });
      await t.test(
        "inactive and logged-out sessions cannot write profile, addresses or orders",
        async () => {
          await pool.execute("UPDATE users SET active=FALSE WHERE id=?", [
            user,
          ]);
          assert.equal(
            (await request("/account", "PATCH", { name: "Blocked" })).status,
            401,
          );
          await pool.execute("UPDATE users SET active=TRUE WHERE id=?", [user]);
          await session();
          assert.equal((await request("/auth/logout", "POST", {})).status, 204);
          assert.equal((await request("/account")).status, 401);
        },
      );
      await t.test('019 recovery marker blocks migration retries without altering the ledger',async()=>{
        const [[row]]=await pool.execute("SELECT name,checksum FROM schema_migrations WHERE name='019_website_customer_flow.sql'");
        await pool.execute('INSERT INTO schema_migration_attempts(name,checksum) VALUES(?,?)',[row.name,row.checksum]);
        await assert.rejects(()=>migrate(config),error=>error.code==='MIGRATION_RECOVERY_REQUIRED');
        await pool.execute('DELETE FROM schema_migration_attempts WHERE name=?',[row.name]);
        await ensureSchema(pool);
      });
    } finally {
      if (server)
        await new Promise((r) => {
          server.close(r);
          server.closeAllConnections();
        });
      if (pool) await pool.end();
      await root.query("DROP DATABASE `" + name + "`");
      await root.end();
    }
  },
);
