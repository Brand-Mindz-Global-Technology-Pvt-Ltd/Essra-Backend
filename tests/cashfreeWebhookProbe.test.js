import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { cashfreeWebhookRouter } from '../src/routes/payment.routes.js';

const post = async (server, body) => {
  const address = server.address();
  return fetch(`http://127.0.0.1:${address.port}/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
};

test('Cashfree dashboard probe gets a side-effect-free acknowledgement while unsigned payment events remain rejected', async (t) => {
  let dbCalls = 0;
  const app = express();
  app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
  app.use(cashfreeWebhookRouter({ execute: async () => { dbCalls += 1; throw new Error('unexpected database access'); } }, {
    CASHFREE_ENV: 'production',
  }, { verifyWebhook: () => false }));
  const server = createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const probe = await post(server, {
    data: { test_object: { test_key: 'test_value' } },
    type: 'WEBHOOK',
    event_time: '2024-11-18T06:02:12.555Z',
  });
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { data: { accepted: true, test: true } });
  assert.equal(dbCalls, 0);

  const unsignedPayment = await post(server, {
    data: { order: { order_id: 'cf_order_123' }, payment: { cf_payment_id: 'pay_123' } },
    type: 'PAYMENT_SUCCESS_WEBHOOK',
  });
  assert.equal(unsignedPayment.status, 401);
  assert.equal(dbCalls, 0);
});
