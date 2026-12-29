import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import { adminPaymentRouter, cashfreeWebhookRouter } from '../src/routes/payment.routes.js';
import { CashfreeError } from '../src/cashfreeProvider.js';
import { errorHandler } from '../src/http.js';

function createPoolMock({ paid = '500.00', refunded = '100.00' } = {}) {
  const queries = [];
  const exec = async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes('SELECT COUNT(*) total')) return [[{ total: 1 }]];
    if (sql.includes('SELECT a.id paymentId')) {
      return [[{
        paymentId: '11111111-1111-4111-8111-111111111111',
        providerOrderId: 'essra_prov_1',
        cashfreeOrderId: 'cf_1',
        paymentEnvironment: 'production',
        paymentStatus: 'Paid',
        paymentMethod: 'upi',
        reconciliationStatus: 'Clear',
        amount: '500.00',
        currency: 'INR',
        failureReason: null,
        transactionDate: '2026-12-28T00:00:00Z',
        orderId: '22222222-2222-4222-8222-222222222222',
        legacyOrderNumber: 'ESSRA-req-1',
        public_order_number: 1,
        orderStatus: 'confirmed',
        customerName: 'Asha',
        customerEmail: 'asha@example.invalid',
        grossPaid: paid,
        refunded,
      }]];
    }
    if (sql.includes('FROM cashfree_payment_attempts a') && sql.includes('FOR UPDATE')) {
      return [[{
        id: '11111111-1111-4111-8111-111111111111',
        order_id: '22222222-2222-4222-8222-222222222222',
        provider_order_id: 'essra_prov_1',
        payment_environment: 'production',
        status: 'Paid',
        currency: 'INR',
        order_status: 'confirmed',
        order_payment_status: 'paid',
      }]];
    }
    if (sql.includes('UNION ALL')) {
      return [[{ paid, refunded: '500.00' }]];
    }
    if (sql.includes('FROM cashfree_payment_transactions') && sql.includes('WHERE attempt_id=?')) {
      return [[{ paid, refunded }]];
    }
    if (sql.includes('FROM order_financial_records') && sql.includes('WHERE order_id=?')) {
      return [[{ paid: '0.00', refunded: '0.00' }]];
    }
    return [[]];
  };
  return {
    queries,
    execute: exec,
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release() {},
      execute: exec,
    }),
  };
}

test('adminPaymentRouter gates refunds on CASHFREE_REFUNDS_ENABLED and processes Cashfree refunds safely', async (t) => {
  const paymentId = '11111111-1111-4111-8111-111111111111';
  const baseConfig = {
    CASHFREE_ENV: 'production',
    CASHFREE_REFUNDS_ENABLED: 'false',
    cashfreeConfigured: true,
  };

  // 1. Disabled by config -> refundsEnabled: false and POST returns 403
  {
    const pool = createPoolMock();
    const app = express();
    app.use(express.json());
    app.use('/admin/payments', adminPaymentRouter(pool, baseConfig, {
      createRefund: async () => { throw new Error('Should not call Cashfree when disabled'); },
    }));
    app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}/admin/payments`;

    const listRes = await fetch(`${base}?search=ESSRA-000001`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.data.refundsEnabled, false);
    assert.ok(pool.queries.some((q) => q.sql.includes('CONVERT(a.provider_order_id USING utf8mb4)')));

    const disabledRes = await fetch(`${base}/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '100.00' }),
    });
    assert.equal(disabledRes.status, 403);
    assert.equal((await disabledRes.json()).error.code, 'REFUNDS_DISABLED');
  }

  // 2. Enabled -> enforces refundable ceiling, reserves transaction, calls Cashfree, updates order
  {
    const pool = createPoolMock({ paid: '500.00', refunded: '100.00' });
    const gatewayCalls = [];
    const app = express();
    app.use(express.json());
    app.use('/admin/payments', adminPaymentRouter(pool, { ...baseConfig, CASHFREE_REFUNDS_ENABLED: 'true' }, {
      createRefund: async (providerOrderId, body, idempotencyKey) => {
        gatewayCalls.push({ providerOrderId, body, idempotencyKey });
        if (body.refund_amount === 300) {
          throw new CashfreeError('The payment provider could not complete the request.', 502, 'REFUND_REJECTED');
        }
        return {
          cf_refund_id: 'cf_rfnd_999',
          refund_id: body.refund_id,
          refund_status: 'SUCCESS',
          refund_amount: body.refund_amount,
          refund_currency: 'INR',
          processed_at: '2026-12-29T07:00:00Z',
        };
      },
    }));
    app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}/admin/payments`;

    const listJson = await (await fetch(base)).json();
    assert.equal(listJson.data.refundsEnabled, true);

    // Rejects exceeding remaining 400.00 before touching gateway
    const overRes = await fetch(`${base}/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '450.00' }),
    });
    assert.equal(overRes.status, 409);
    assert.equal((await overRes.json()).error.code, 'REFUND_EXCEEDS_COLLECTED');
    assert.equal(gatewayCalls.length, 0);

    // Provider 502 marks reserved row Failed
    const rejRes = await fetch(`${base}/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '300.00' }),
    });
    assert.equal(rejRes.status, 502);
    assert.ok(pool.queries.some((q) => q.sql.includes("UPDATE cashfree_payment_transactions SET status='Failed'")));

    // Valid full remaining refund of 400.00 succeeds and marks order refunded
    const okRes = await fetch(`${base}/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '400.00', reason: 'Customer return' }),
    });
    assert.equal(okRes.status, 201);
    const okJson = await okRes.json();
    assert.equal(okJson.data.status, 'Completed');
    assert.equal(okJson.data.providerReference, 'cf_rfnd_999');
    assert.equal(okJson.data.amount, '400.00');
    assert.equal(gatewayCalls[1].providerOrderId, 'essra_prov_1');
    assert.equal(gatewayCalls[1].body.refund_amount, 400);
    assert.equal(gatewayCalls[1].body.refund_note, 'Customer return');
    assert.ok(pool.queries.some((q) => q.sql.includes("UPDATE account_orders SET payment_status='refunded'")));
  }

  // 3. IP whitelist rejection returns clear actionable message + Pending refund syncs via webhook & GET /refunds/:refundId
  {
    const pool = createPoolMock({ paid: '500.00', refunded: '0.00' });
    const origExec = pool.execute;
    const webhookSecret = 'test-webhook-secret';
    let currentStatus = 'Pending';
    let currentRef = 'rfnd_pending_1';
    const syncedExec = async (sql, params = []) => {
      if (sql.includes("FROM cashfree_payment_transactions") && sql.includes("WHERE id=? AND kind='Refund'") || (sql.includes("FROM cashfree_payment_transactions t") && sql.includes("t.id=? AND t.kind='Refund'"))) {
        return [[{
          id: '33333333-3333-4333-8333-333333333333',
          attemptId: paymentId,
          orderId: '22222222-2222-4222-8222-222222222222',
          providerReference: currentRef,
          status: currentStatus,
          amount: '250.00',
          currency: 'INR',
          transactionAt: '2026-12-29T07:00:00Z',
          providerOrderId: 'essra_prov_1',
        }]];
      }
      if (sql.includes("SELECT id,order_id,provider_reference FROM cashfree_payment_transactions WHERE attempt_id=? AND kind='Refund'")) {
        return [[{
          id: '33333333-3333-4333-8333-333333333333',
          order_id: '22222222-2222-4222-8222-222222222222',
          provider_reference: currentRef,
        }]];
      }
      if (sql.includes('SELECT id,order_id FROM cashfree_payment_attempts WHERE provider_order_id=?')) {
        return [[{ id: paymentId, order_id: '22222222-2222-4222-8222-222222222222' }]];
      }
      if (sql.includes('UNION ALL')) {
        return [[{ paid: '500.00', refunded: '250.00' }]];
      }
      if (sql.startsWith('UPDATE cashfree_payment_transactions SET status=?,provider_reference=?')) {
        currentStatus = params[0];
        currentRef = params[1];
      }
      return origExec(sql, params);
    };
    pool.execute = syncedExec;
    pool.getConnection = async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release() {},
      execute: syncedExec,
    });

    const app = express();
    app.use(express.json({
      verify: (req, _res, buf) => { req.rawBody = buf; },
    }));
    const provider = {
      createRefund: async (_providerOrderId, body) => {
        if (body.refund_amount === 100) {
          throw new CashfreeError('The payment provider could not complete the request.', 502, 'ip_not_whitelisted');
        }
        return {
          cf_refund_id: 'cf_pend_1',
          refund_id: body.refund_id,
          refund_status: 'PENDING',
        };
      },
      getRefund: async () => ({
        cf_refund_id: 'cf_settled_1',
        refund_id: 'rfnd_pending_1',
        refund_status: 'SUCCESS',
        processed_at: '2026-12-29T07:05:00Z',
      }),
      verifyWebhook: (signature, timestamp, rawBody) => {
        const expected = createHmac('sha256', webhookSecret).update(timestamp).update(rawBody).digest('base64');
        return signature === expected;
      },
    };
    app.use('/admin/payments', adminPaymentRouter(pool, { ...baseConfig, CASHFREE_REFUNDS_ENABLED: 'true', CASHFREE_WEBHOOK_SECRET: webhookSecret }, provider));
    app.use('/webhooks', cashfreeWebhookRouter(pool, { ...baseConfig, CASHFREE_REFUNDS_ENABLED: 'true', CASHFREE_WEBHOOK_SECRET: webhookSecret }, provider));
    app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = `http://127.0.0.1:${server.address().port}`;

    const ipRes = await fetch(`${origin}/admin/payments/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '100.00' }),
    });
    assert.equal(ipRes.status, 502);
    assert.equal((await ipRes.json()).error.code, 'CASHFREE_IP_NOT_WHITELISTED');

    const pendRes = await fetch(`${origin}/admin/payments/${paymentId}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '250.00' }),
    });
    assert.equal(pendRes.status, 201);
    const pendJson = await pendRes.json();
    assert.equal(pendJson.data.status, 'Pending');
    assert.ok(pendJson.data.providerReference.startsWith('rfnd_'));

    const webhookPayload = JSON.stringify({
      type: 'REFUND_STATUS_WEBHOOK',
      event_time: '2026-12-29T07:05:01Z',
      data: {
        refund: {
          order_id: 'essra_prov_1',
          refund_id: 'rfnd_pending_1',
          cf_refund_id: 'cf_settled_1',
          refund_status: 'SUCCESS',
        },
      },
    });
    const ts = '1787260900000';
    const sig = createHmac('sha256', webhookSecret).update(ts).update(Buffer.from(webhookPayload)).digest('base64');
    const whRes = await fetch(`${origin}/webhooks/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig, 'x-webhook-timestamp': ts },
      body: webhookPayload,
    });
    assert.equal(whRes.status, 200);
    assert.equal(currentStatus, 'Completed');
    assert.equal(currentRef, 'cf_settled_1');
    assert.ok(pool.queries.some((q) => q.sql.includes("UPDATE account_orders SET payment_status='partially_refunded'")));
  }
});
