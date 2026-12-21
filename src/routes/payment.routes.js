import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { parse, ok, fail } from '../http.js';
import { transaction } from '../db.js';
import { minorUnits } from '../financialAmounts.js';
import { createCashfreeProvider } from '../cashfreeProvider.js';
import { couponCodeInput, couponQuote } from '../coupons.js';
import { lockCheckoutSession } from '../customerSession.js';
import { validateAddress } from '../customerValidation.js';

const uuid = z.string().uuid();
const amountCents = (value) => {
  try { return minorUnits(String(value)); } catch { return -1n; }
};
const cashfreeEnabled = (config) => config.cashfreeCustomerPaymentsAvailable === true;
const requireSandboxAdmin = (req, config) => {
  if (!config.cashfreeSandboxTestingAvailable) fail(503, 'SANDBOX_TESTING_UNAVAILABLE', 'Restricted sandbox testing is not enabled.');
  if (!config.cashfreeSandboxTesterAdmins.includes(String(req.admin?.email || '').toLowerCase())) fail(403, 'SANDBOX_TESTER_NOT_ALLOWED', 'This admin account is not approved for sandbox testing.');
};
async function sandboxOwnerAdminId(db, config) {
  const emails = config.cashfreeSandboxTesterAdmins || [];
  if (!emails.length) return null;
  const [admins] = await db.execute(`SELECT id FROM admin WHERE active=1 AND LOWER(email) IN (${emails.map(() => '?').join(',')}) ORDER BY email LIMIT 1`, emails);
  return admins[0]?.id || null;
}
const safeReason = (value) => String(value || '').replace(/[^a-zA-Z0-9 _.-]/g, '').slice(0, 180) || 'Payment not completed';
const sandboxCheckoutInput = z.object({
  requestId: uuid,
  expectedTotal: z.number().nonnegative().max(100000000),
  couponCode: z.preprocess((value) => value === '' ? undefined : value, couponCodeInput.optional()),
  items: z.array(z.object({ productId: z.string().trim().min(1).max(100), quantity: z.number().int().min(1).max(99) }).strict()).min(1).max(100),
  delivery: z.object({ name: z.string().trim().min(1).max(100), email: z.string().trim().email().max(254), phone: z.string().trim().min(7).max(30), address: z.string().trim().min(1).max(250), city: z.string().trim().min(1).max(100), region: z.string().trim().min(1).max(100), postalCode: z.string().trim().max(20), country: z.string().trim().min(1).max(100) }).strict(),
}).strict();
// Cashfree's dashboard connectivity probe is a non-payment WEBHOOK envelope.
// Acknowledge only its documented/reported sentinel payload; never infer a
// payment from this request or write it to the payment/event ledgers.
const isCashfreeDashboardProbe = (body) => body?.type === 'WEBHOOK'
  && typeof body.event_time === 'string'
  && Number.isFinite(Date.parse(body.event_time))
  && body.data?.test_object?.test_key === 'test_value'
  && Object.keys(body).sort().join(',') === 'data,event_time,type'
  && Object.keys(body.data || {}).join(',') === 'test_object'
  && Object.keys(body.data.test_object || {}).sort().join(',') === 'test_key';

async function ownedOrder(db, orderId, userId, lock = false) {
  const [rows] = await db.execute(`SELECT id,user_id,order_number,status,currency,total,payment_status,payment_method,shipping_address FROM account_orders WHERE id=? AND user_id=?${lock ? ' FOR UPDATE' : ''}`, [orderId, userId]);
  if (!rows.length) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
  return rows[0];
}

async function createAttempt(pool, config, provider, orderId, userId) {
  if (!cashfreeEnabled(config)) fail(503, 'ONLINE_PAYMENT_UNAVAILABLE', 'Online payments are temporarily unavailable. Choose cash on delivery or try again later.');
  const selected = await transaction(pool, async (db) => {
    const order = await ownedOrder(db, orderId, userId, true);
    if (order.currency !== 'INR') fail(422, 'UNSUPPORTED_CURRENCY', 'Cashfree checkout is currently available for INR orders only.');
    if (order.payment_method !== 'cashfree') fail(409, 'PAYMENT_METHOD_MISMATCH', 'This order was not created for online payment.');
    if (String(order.payment_status).toLowerCase() === 'paid') return { paid: true, order };
    if (['cancelled', 'canceled', 'refunded'].includes(String(order.status).toLowerCase())) fail(409, 'ORDER_CLOSED', 'This order is closed and cannot be paid.');
    const [existingRows] = await db.execute("SELECT * FROM cashfree_payment_attempts WHERE order_id=? AND status IN ('Creating','Pending','Unknown') ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE", [orderId]);
    if (existingRows.length) {
      const current = existingRows[0];
      if (current.status === 'Unknown' || current.status === 'Creating') fail(409, 'PAYMENT_RECONCILIATION_PENDING', 'Payment setup is being checked. Please wait before trying again.');
      if (current.status === 'Pending') {
        if (current.session_expires_at && new Date(current.session_expires_at).getTime() <= Date.now()) fail(409, 'PAYMENT_RECONCILIATION_PENDING', 'The previous payment session expired. Check its status before retrying.');
        return { order, attempt: current, reused: true };
      }
    }
    const [[number]] = await db.execute('SELECT COALESCE(MAX(attempt_number),0)+1 nextAttempt FROM cashfree_payment_attempts WHERE order_id=?', [orderId]);
    const id = randomUUID(), providerOrderId = `essra_${randomUUID().replaceAll('-', '')}`, idempotencyKey = randomUUID();
    await db.execute("INSERT INTO cashfree_payment_attempts(id,order_id,provider_order_id,idempotency_key,attempt_number,amount,currency,status) VALUES(?,?,?,?,?,?,?,'Creating')", [id, orderId, providerOrderId, idempotencyKey, number.nextAttempt, order.total, order.currency]);
    return { order, attempt: { id, order_id: orderId, provider_order_id: providerOrderId, idempotency_key: idempotencyKey, amount: order.total, currency: order.currency }, reused: false };
  });
  if (selected.paid) return { status: 'paid', orderId, orderNumber: selected.order.order_number };
  if (selected.reused) return { status: selected.attempt.status, attemptId: selected.attempt.id, paymentSessionId: selected.attempt.payment_session_id, environment: config.CASHFREE_ENV };

  const address = typeof selected.order.shipping_address === 'string' ? JSON.parse(selected.order.shipping_address) : selected.order.shipping_address || {};
  const returnUrl = new URL(config.CASHFREE_SANDBOX_RETURN_URL);
  returnUrl.searchParams.set('orderId', orderId);
  try {
    const response = await provider.createOrder({
      order_id: selected.attempt.provider_order_id,
      order_amount: Number(amountCents(selected.order.total)) / 100,
      order_currency: selected.order.currency,
      customer_details: {
        customer_id: userId,
        customer_name: String(address.recipient || address.name || 'ESSRA customer').slice(0, 120),
        customer_email: String(address.email || '').slice(0, 254),
        customer_phone: String(address.phone || '').replace(/[^+\d]/g, '').slice(0, 16),
      },
      order_meta: { return_url: returnUrl.toString(), notify_url: config.CASHFREE_NOTIFY_URL },
      order_note: `ESSRA order ${selected.order.order_number}`.slice(0, 250),
    }, selected.attempt.idempotency_key);
    if (!response?.payment_session_id || response?.order_id !== selected.attempt.provider_order_id) throw new Error('Invalid Cashfree response');
    await pool.execute("UPDATE cashfree_payment_attempts SET cashfree_order_id=?,payment_session_id=?,session_expires_at=?,status='Pending' WHERE id=? AND status IN ('Creating','Unknown')", [String(response.cf_order_id || ''), response.payment_session_id, response.order_expiry_time ? new Date(response.order_expiry_time) : null, selected.attempt.id]);
    return { status: 'Pending', attemptId: selected.attempt.id, paymentSessionId: response.payment_session_id, environment: config.CASHFREE_ENV };
  } catch (error) {
    const unknown = error.status === 503;
    await pool.execute('UPDATE cashfree_payment_attempts SET status=?,failure_reason=? WHERE id=?', [unknown ? 'Unknown' : 'Failed', safeReason(error.providerCode || error.message), selected.attempt.id]);
    throw error;
  }
}

async function verifyAttempt(pool, provider, orderId, userId, attemptId = null) {
  const [rows] = await pool.execute(`SELECT a.*,o.user_id,o.order_number,o.status order_status,o.currency order_currency,o.total FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.order_id=? AND o.user_id=?${attemptId ? ' AND a.id=?' : ''} ORDER BY a.attempt_number DESC LIMIT 1`, attemptId ? [orderId, userId, attemptId] : [orderId, userId]);
  if (!rows.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found.');
  const attempt = rows[0];
  if (attempt.status === 'Paid') return { status: 'paid', orderId, orderNumber: attempt.order_number };
  let providerOrder, payments;
  try {
    [providerOrder, payments] = await Promise.all([provider.getOrder(attempt.provider_order_id), provider.getPayments(attempt.provider_order_id)]);
  } catch (error) {
    await pool.execute("UPDATE cashfree_payment_attempts SET reconciliation_status='Review',status=IF(status='Paid',status,'Unknown') WHERE id=?", [attempt.id]);
    throw error;
  }
  if (providerOrder?.order_status !== 'PAID') {
    const next = providerOrder?.order_status === 'EXPIRED' ? 'Expired' : Array.isArray(payments) && payments.some((p) => p.payment_status === 'FAILED') ? 'Failed' : 'Pending';
    await pool.execute("UPDATE cashfree_payment_attempts SET status=IF(status='Paid',status,?),failure_reason=IF(?='Failed','Payment failed',failure_reason) WHERE id=?", [next, next, attempt.id]);
    return { status: next.toLowerCase(), orderId, orderNumber: attempt.order_number };
  }
  const successful = (Array.isArray(payments) ? payments : []).filter((payment) => payment.payment_status === 'SUCCESS' && payment.is_captured !== false);
  if (!successful.length) {
    await pool.execute("UPDATE cashfree_payment_attempts SET reconciliation_status='Review' WHERE id=?", [attempt.id]);
    fail(409, 'PAYMENT_RECONCILIATION_REQUIRED', 'The provider reports a paid order without a verified captured payment. Support review is required.');
  }
  const paid = successful.find((payment) => amountCents(payment.payment_amount) === amountCents(attempt.amount) && payment.payment_currency === attempt.currency && payment.order_currency === attempt.currency && amountCents(payment.order_amount) === amountCents(attempt.amount));
  if (!paid) {
    await pool.execute("UPDATE cashfree_payment_attempts SET reconciliation_status='Review' WHERE id=?", [attempt.id]);
    fail(409, 'PAYMENT_AMOUNT_MISMATCH', 'The payment amount or currency needs a manual reconciliation review.');
  }
  const result = await transaction(pool, async (db) => {
    const [locked] = await db.execute('SELECT id,status,payment_status,total,currency FROM account_orders WHERE id=? AND user_id=? FOR UPDATE', [orderId, userId]);
    if (!locked.length) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const [lockedAttempts] = await db.execute('SELECT * FROM cashfree_payment_attempts WHERE id=? FOR UPDATE', [attempt.id]);
    if (!lockedAttempts.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found.');
    const [existing] = await db.execute("SELECT id FROM cashfree_payment_transactions WHERE provider_reference=? AND kind='Payment'", [String(paid.cf_payment_id)]);
    if (!existing.length) {
      await db.execute("INSERT INTO cashfree_payment_transactions(id,attempt_id,order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Payment','Completed',?,?,?,?)", [randomUUID(), attempt.id, orderId, String(paid.cf_payment_id), paid.payment_amount, paid.payment_currency, String(paid.payment_group || '').slice(0, 80) || null, new Date(paid.payment_completion_time || paid.payment_time || Date.now())]);
    }
    const late = ['cancelled', 'canceled'].includes(String(locked[0].status).toLowerCase());
    const [otherPaid] = await db.execute("SELECT id FROM cashfree_payment_transactions WHERE order_id=? AND kind='Payment' AND status='Completed' AND provider_reference<>?", [orderId, String(paid.cf_payment_id)]);
    const totalMismatch = amountCents(locked[0].total) !== amountCents(paid.payment_amount) || locked[0].currency !== paid.payment_currency;
    await db.execute("UPDATE cashfree_payment_attempts SET status='Paid',cashfree_order_id=?,payment_method=?,verified_at=UTC_TIMESTAMP(),reconciliation_status=? WHERE id=?", [String(providerOrder.cf_order_id || attempt.cashfree_order_id || ''), String(paid.payment_group || '').slice(0, 80) || null, late || otherPaid.length || totalMismatch ? 'Review' : 'Clear', attempt.id]);
    if (totalMismatch) return { status: 'paid_review', orderId, orderNumber: attempt.order_number };
    if (!late) await db.execute("UPDATE account_orders SET payment_status='paid',payment_method='cashfree',status=IF(LOWER(status)='pending','confirmed',status) WHERE id=?", [orderId]);
    else await db.execute("UPDATE account_orders SET payment_status='paid',payment_method='cashfree' WHERE id=?", [orderId]);
    return { status: late || otherPaid.length ? 'paid_review' : 'paid', orderId, orderNumber: attempt.order_number };
  });
  return result;
}

async function createSandboxAttempt(pool, config, provider, admin, requestId, retryOrderId = null) {
  if (!config.cashfreeSandboxTestingAvailable || !config.cashfreeSandboxTesterAdmins.includes(String(admin?.email || '').toLowerCase())) fail(403, 'SANDBOX_TESTER_NOT_ALLOWED', 'Restricted sandbox testing is not available to this admin account.');
  if (config.CASHFREE_ENV !== 'sandbox') fail(503, 'SANDBOX_ENVIRONMENT_REQUIRED', 'Sandbox credentials are not active.');
  const sandboxOrderNumber = `ESSRA-SBX-${requestId.replaceAll('-', '').toUpperCase()}`;
  const selected = await transaction(pool, async (db) => {
    const [existingOrders] = retryOrderId
      ? await db.execute('SELECT * FROM cashfree_sandbox_orders WHERE id=? AND created_by_admin_id=? FOR UPDATE', [retryOrderId, admin.id])
      : await db.execute('SELECT * FROM cashfree_sandbox_orders WHERE test_order_number=? AND created_by_admin_id=? FOR UPDATE', [sandboxOrderNumber, admin.id]);
    if (retryOrderId && !existingOrders.length) fail(404, 'SANDBOX_ORDER_NOT_FOUND', 'Sandbox test order not found.');
    let order;
    if (existingOrders.length) order = existingOrders[0];
    else {
      const id = randomUUID();
      await db.execute("INSERT INTO cashfree_sandbox_orders(id,test_order_number,created_by_admin_id,customer_name,customer_email,customer_phone,amount,currency,status) VALUES(?,?,?,?,?,?,?,'INR','Created')", [id, sandboxOrderNumber, admin.id, config.CASHFREE_SANDBOX_TEST_CUSTOMER_NAME, config.CASHFREE_SANDBOX_TEST_CUSTOMER_EMAIL, config.CASHFREE_SANDBOX_TEST_CUSTOMER_PHONE, config.CASHFREE_SANDBOX_TEST_AMOUNT]);
      order = { id, test_order_number: sandboxOrderNumber, amount: config.CASHFREE_SANDBOX_TEST_AMOUNT, currency: 'INR', status: 'Created' };
    }
    if (order.status === 'Paid') return { paid: true, order };
    if (order.status === 'Review') fail(409, 'SANDBOX_PAYMENT_RECONCILIATION_PENDING', 'This sandbox order needs reconciliation before another attempt.');
    const [existingAttempts] = await db.execute("SELECT * FROM cashfree_sandbox_payment_attempts WHERE sandbox_order_id=? AND status IN ('Creating','Pending','Unknown') ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE", [order.id]);
    if (existingAttempts.length) {
      const current = existingAttempts[0];
      if (current.status !== 'Pending' || (current.session_expires_at && new Date(current.session_expires_at).getTime() <= Date.now())) fail(409, 'SANDBOX_PAYMENT_RECONCILIATION_PENDING', 'The previous sandbox attempt must be reconciled before another attempt.');
      return { order, attempt: current, reused: true };
    }
    const [[number]] = await db.execute('SELECT COALESCE(MAX(attempt_number),0)+1 nextAttempt FROM cashfree_sandbox_payment_attempts WHERE sandbox_order_id=?', [order.id]);
    if (order.status === 'Failed') await db.execute("UPDATE cashfree_sandbox_orders SET status='Created' WHERE id=? AND status='Failed'", [order.id]);
    const id = randomUUID(), providerOrderId = `essra_sbx_${randomUUID().replaceAll('-', '')}`, idempotencyKey = randomUUID();
    await db.execute("INSERT INTO cashfree_sandbox_payment_attempts(id,sandbox_order_id,provider_order_id,idempotency_key,attempt_number,amount,currency,status) VALUES(?,?,?,?,?,?,?,'Creating')", [id, order.id, providerOrderId, idempotencyKey, number.nextAttempt, order.amount, order.currency]);
    return { order, attempt: { id, sandbox_order_id: order.id, provider_order_id: providerOrderId, idempotency_key: idempotencyKey, amount: order.amount, currency: order.currency }, reused: false };
  });
  if (selected.paid) return { status: 'paid', testMode: true, sandboxOrderId: selected.order.id, orderNumber: selected.order.test_order_number };
  if (selected.reused) return { status: selected.attempt.status, testMode: true, attemptId: selected.attempt.id, paymentSessionId: selected.attempt.payment_session_id, environment: 'sandbox' };
  const returnUrl = new URL(config.CASHFREE_RETURN_URL);
  returnUrl.searchParams.set('view', 'payments');
  returnUrl.searchParams.set('sandboxAttemptId', selected.attempt.id);
  try {
    const response = await provider.createOrder({
      order_id: selected.attempt.provider_order_id,
      order_amount: Number(amountCents(selected.order.amount)) / 100,
      order_currency: 'INR',
      customer_details: {
        customer_id: `sandbox_${admin.id.replaceAll('-', '').slice(0, 32)}`,
        customer_name: config.CASHFREE_SANDBOX_TEST_CUSTOMER_NAME,
        customer_email: config.CASHFREE_SANDBOX_TEST_CUSTOMER_EMAIL,
        customer_phone: config.CASHFREE_SANDBOX_TEST_CUSTOMER_PHONE.replace(/\D/g, '').slice(-10),
      },
      order_meta: { return_url: returnUrl.toString(), notify_url: config.CASHFREE_NOTIFY_URL },
      order_note: `ESSRA restricted sandbox test ${selected.order.test_order_number}`.slice(0, 250),
    }, selected.attempt.idempotency_key);
    if (!response?.payment_session_id || response?.order_id !== selected.attempt.provider_order_id) throw new Error('Invalid Cashfree response');
    await pool.execute("UPDATE cashfree_sandbox_payment_attempts SET cashfree_order_id=?,payment_session_id=?,session_expires_at=?,status='Pending' WHERE id=? AND status IN ('Creating','Unknown')", [String(response.cf_order_id || ''), response.payment_session_id, response.order_expiry_time ? new Date(response.order_expiry_time) : null, selected.attempt.id]);
    return { status: 'Pending', testMode: true, attemptId: selected.attempt.id, sandboxOrderId: selected.order.id, paymentSessionId: response.payment_session_id, environment: 'sandbox' };
  } catch (error) {
    const unknown = error.status === 503;
    await pool.execute('UPDATE cashfree_sandbox_payment_attempts SET status=?,failure_reason=? WHERE id=?', [unknown ? 'Unknown' : 'Failed', safeReason(error.providerCode || error.message), selected.attempt.id]);
    throw error;
  }
}

async function verifySandboxAttempt(pool, provider, attemptId) {
  const [rows] = await pool.execute('SELECT a.*,o.test_order_number,o.status sandbox_order_status,o.amount order_amount,o.currency order_currency FROM cashfree_sandbox_payment_attempts a JOIN cashfree_sandbox_orders o ON o.id=a.sandbox_order_id WHERE a.id=?', [attemptId]);
  if (!rows.length) fail(404, 'SANDBOX_PAYMENT_NOT_FOUND', 'Sandbox payment attempt not found.');
  const attempt = rows[0];
  if (attempt.status === 'Paid') return { status: 'paid', testMode: true, attemptId, orderNumber: attempt.test_order_number };
  let providerOrder, payments;
  try { [providerOrder, payments] = await Promise.all([provider.getOrder(attempt.provider_order_id), provider.getPayments(attempt.provider_order_id)]); }
  catch (error) { await pool.execute("UPDATE cashfree_sandbox_payment_attempts SET status='Unknown',reconciliation_status='Review' WHERE id=?", [attemptId]); throw error; }
  if (providerOrder?.order_status !== 'PAID') {
    const status = ['EXPIRED','TERMINATED'].includes(providerOrder?.order_status) ? 'Expired' : Array.isArray(payments) && payments.some((payment) => ['FAILED','USER_DROPPED','CANCELLED'].includes(payment.payment_status)) ? 'Failed' : 'Pending';
    await pool.execute('UPDATE cashfree_sandbox_payment_attempts SET status=?,failure_reason=IF(?=\'Failed\',\'Sandbox payment failed\',failure_reason) WHERE id=?', [status, status, attemptId]);
    if (status === 'Failed' || status === 'Expired') await pool.execute("UPDATE cashfree_sandbox_orders SET status='Failed' WHERE id=? AND status='Created'", [attempt.sandbox_order_id]);
    return { status: status.toLowerCase(), testMode: true, attemptId, orderNumber: attempt.test_order_number };
  }
  const success = (Array.isArray(payments) ? payments : []).filter((payment) => payment.payment_status === 'SUCCESS' && payment.is_captured !== false);
  const paid = success.find((payment) => amountCents(payment.payment_amount) === amountCents(attempt.amount) && payment.payment_currency === attempt.currency && amountCents(payment.order_amount) === amountCents(attempt.amount) && payment.order_currency === attempt.currency);
  if (!paid) {
    await pool.execute("UPDATE cashfree_sandbox_payment_attempts SET reconciliation_status='Review' WHERE id=?", [attemptId]);
    await pool.execute("UPDATE cashfree_sandbox_orders SET status='Review' WHERE id=?", [attempt.sandbox_order_id]);
    fail(409, 'SANDBOX_PAYMENT_RECONCILIATION_REQUIRED', 'Sandbox payment requires reconciliation.');
  }
  const settled = await transaction(pool, async (db) => {
    const [[locked]] = await db.execute('SELECT id,amount,currency FROM cashfree_sandbox_orders WHERE id=? FOR UPDATE', [attempt.sandbox_order_id]);
    if (!locked || amountCents(locked.amount) !== amountCents(paid.payment_amount) || locked.currency !== paid.payment_currency) {
      await db.execute("UPDATE cashfree_sandbox_payment_attempts SET reconciliation_status='Review' WHERE id=?", [attemptId]);
      await db.execute("UPDATE cashfree_sandbox_orders SET status='Review' WHERE id=?", [attempt.sandbox_order_id]);
      return false;
    }
    await db.execute("INSERT INTO cashfree_sandbox_payment_transactions(id,attempt_id,sandbox_order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Payment','Completed',?,?,?,?) ON DUPLICATE KEY UPDATE provider_reference=provider_reference", [randomUUID(), attemptId, attempt.sandbox_order_id, String(paid.cf_payment_id), paid.payment_amount, paid.payment_currency, String(paid.payment_group || '').slice(0, 80) || null, new Date(paid.payment_completion_time || paid.payment_time || Date.now())]);
    await db.execute("UPDATE cashfree_sandbox_payment_attempts SET status='Paid',cashfree_order_id=?,payment_method=?,verified_at=UTC_TIMESTAMP(),reconciliation_status='Clear' WHERE id=?", [String(providerOrder.cf_order_id || attempt.cashfree_order_id || ''), String(paid.payment_group || '').slice(0, 80) || null, attemptId]);
    await db.execute("UPDATE cashfree_sandbox_orders SET status='Paid' WHERE id=?", [attempt.sandbox_order_id]);
    return true;
  });
  if (!settled) return { status: 'paid_review', testMode: true, attemptId, orderNumber: attempt.test_order_number };
  return { status: 'paid', testMode: true, attemptId, orderNumber: attempt.test_order_number };
}

async function createCustomerSandboxAttempt(pool, config, provider, user, input, csrfToken) {
  if (!config.cashfreeSandboxCheckoutAvailable || config.CASHFREE_ENV !== 'sandbox') fail(503, 'SANDBOX_CHECKOUT_UNAVAILABLE', 'Test checkout is temporarily unavailable.');
  if (String(input.delivery.email).toLowerCase() !== String(user.email).toLowerCase()) fail(422, 'EMAIL_MISMATCH', 'Use the email address on your signed-in account.');
  const address = validateAddress({ phone: input.delivery.phone, line1: input.delivery.address, country: input.delivery.country, postalCode: input.delivery.postalCode });
  const selected = await transaction(pool, async (db) => {
    await lockCheckoutSession(db, user, csrfToken);
    const ownerAdminId = await sandboxOwnerAdminId(db, config);
    if (!ownerAdminId) fail(503, 'SANDBOX_CHECKOUT_UNAVAILABLE', 'Test checkout is not configured for an active administrator.');
    const ids = input.items.map((item) => item.productId);
    if (new Set(ids).size !== ids.length) fail(422, 'INVALID_ITEMS', 'Choose unique products for checkout.');
    const [products] = await db.execute(`SELECT p.id,p.name,p.price,p.active,p.in_stock,c.active category_active FROM products p LEFT JOIN category c ON c.id=p.category_id WHERE p.id IN (${ids.map(() => '?').join(',')}) ORDER BY p.id FOR UPDATE`, ids);
    const items = input.items.map((item) => {
      const product = products.find((row) => row.id === item.productId);
      if (!product || !product.active || !product.in_stock || product.category_active === 0) fail(409, 'PRODUCT_UNAVAILABLE', 'One or more products are no longer available. Refresh your cart.');
      const cents = Math.round(Number(product.price) * 100);
      if (!Number.isSafeInteger(cents) || cents < 0) fail(409, 'PRODUCT_UNAVAILABLE', 'A product price could not be confirmed.');
      return { productId: item.productId, name: product.name, quantity: item.quantity, unitPrice: cents / 100, lineTotal: cents * item.quantity / 100 };
    });
    const quote = await couponQuote(db, input.couponCode, user.id, items);
    if (amountCents(quote.total) < 1n) fail(422, 'TEST_AMOUNT_TOO_LOW', 'Test checkout must have a payable amount of at least ₹0.01.');
    if (Math.round(input.expectedTotal * 100) !== Math.round(quote.total * 100)) fail(409, 'PRICE_CHANGED', 'Product prices have changed. Review your updated cart before continuing.');
    const testOrderNumber = `ESSRA-SBX-C-${input.requestId.replaceAll('-', '').toUpperCase()}`;
    const [existing] = await db.execute('SELECT * FROM cashfree_sandbox_orders WHERE test_order_number=? AND created_by_admin_id=? FOR UPDATE', [testOrderNumber, ownerAdminId]);
    let order = existing[0];
    if (!order) {
      const id = randomUUID();
      await db.execute("INSERT INTO cashfree_sandbox_orders(id,test_order_number,created_by_admin_id,customer_name,customer_email,customer_phone,amount,currency,status) VALUES(?,?,?,?,?,?,?,'INR','Created')", [id, testOrderNumber, ownerAdminId, input.delivery.name, user.email, address.phone, quote.total]);
      order = { id, test_order_number: testOrderNumber, amount: quote.total, currency: 'INR', status: 'Created' };
    } else if (String(order.customer_email).toLowerCase() !== String(user.email).toLowerCase()) fail(409, 'CHECKOUT_ALREADY_STARTED', 'This test checkout belongs to a different account.');
    if (order.status === 'Paid') fail(409, 'TEST_PAYMENT_ALREADY_COMPLETED', 'This test checkout is already complete. Start a new checkout to test again.');
    if (order.status === 'Review') fail(409, 'SANDBOX_PAYMENT_RECONCILIATION_PENDING', 'This test payment needs reconciliation before retrying.');
    const [pending] = await db.execute("SELECT * FROM cashfree_sandbox_payment_attempts WHERE sandbox_order_id=? AND status IN ('Creating','Pending','Unknown') ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE", [order.id]);
    if (pending.length) {
      const attempt = pending[0];
      if (attempt.status !== 'Pending' || (attempt.session_expires_at && new Date(attempt.session_expires_at).getTime() <= Date.now())) fail(409, 'SANDBOX_PAYMENT_RECONCILIATION_PENDING', 'The previous test payment must be checked before trying again.');
      return { order, attempt, reused: true };
    }
    const [[number]] = await db.execute('SELECT COALESCE(MAX(attempt_number),0)+1 nextAttempt FROM cashfree_sandbox_payment_attempts WHERE sandbox_order_id=?', [order.id]);
    if (order.status === 'Failed') await db.execute("UPDATE cashfree_sandbox_orders SET status='Created' WHERE id=? AND status='Failed'", [order.id]);
    const id = randomUUID(), providerOrderId = `essra_sbx_${randomUUID().replaceAll('-', '')}`, idempotencyKey = randomUUID();
    await db.execute("INSERT INTO cashfree_sandbox_payment_attempts(id,sandbox_order_id,provider_order_id,idempotency_key,attempt_number,amount,currency,status) VALUES(?,?,?,?,?,?,?,'Creating')", [id, order.id, providerOrderId, idempotencyKey, number.nextAttempt, order.amount, order.currency]);
    return { order, attempt: { id, sandbox_order_id: order.id, provider_order_id: providerOrderId, idempotency_key: idempotencyKey, amount: order.amount, currency: order.currency }, reused: false };
  });
  if (selected.reused) return { status: selected.attempt.status, testMode: true, environment: 'sandbox', attemptId: selected.attempt.id, paymentSessionId: selected.attempt.payment_session_id };
  const returnUrl = new URL(config.CASHFREE_RETURN_URL);
  returnUrl.searchParams.set('sandboxAttemptId', selected.attempt.id);
  try {
    const response = await provider.createOrder({
      order_id: selected.attempt.provider_order_id,
      order_amount: Number(amountCents(selected.order.amount)) / 100,
      order_currency: 'INR',
      customer_details: { customer_id: `essra_sbx_c_${user.id.replaceAll('-', '').slice(0, 24)}`, customer_name: input.delivery.name, customer_email: user.email, customer_phone: address.phone.replace(/\D/g, '').slice(-10) },
      order_meta: { return_url: returnUrl.toString(), notify_url: config.CASHFREE_NOTIFY_URL },
      order_note: `ESSRA test checkout ${selected.order.test_order_number}`.slice(0, 250),
    }, selected.attempt.idempotency_key);
    if (!response?.payment_session_id || response?.order_id !== selected.attempt.provider_order_id) throw new Error('Invalid Cashfree response');
    await pool.execute("UPDATE cashfree_sandbox_payment_attempts SET cashfree_order_id=?,payment_session_id=?,session_expires_at=?,status='Pending' WHERE id=? AND status IN ('Creating','Unknown')", [String(response.cf_order_id || ''), response.payment_session_id, response.order_expiry_time ? new Date(response.order_expiry_time) : null, selected.attempt.id]);
    return { status: 'Pending', testMode: true, environment: 'sandbox', attemptId: selected.attempt.id, paymentSessionId: response.payment_session_id };
  } catch (error) {
    await pool.execute('UPDATE cashfree_sandbox_payment_attempts SET status=?,failure_reason=? WHERE id=?', [error.status === 503 ? 'Unknown' : 'Failed', safeReason(error.providerCode || error.message), selected.attempt.id]);
    throw error;
  }
}

export function customerPaymentRouter(pool, config, provider = createCashfreeProvider(config)) {
  const router = Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (req) => req.user.id });
  router.get('/config', (_req, res) => ok(res, { cashfreeEnabled: cashfreeEnabled(config), sandboxCheckoutEnabled: config.cashfreeSandboxCheckoutAvailable === true, environment: cashfreeEnabled(config) ? config.CASHFREE_ENV : config.cashfreeSandboxCheckoutAvailable ? 'sandbox' : null, currency: 'INR' }));
  router.post('/cashfree/sandbox-checkout', limiter, async (req, res) => {
    const input = parse(sandboxCheckoutInput, req.body);
    return ok(res, await createCustomerSandboxAttempt(pool, config, provider, req.user, input, req.get('X-CSRF-Token')), 201);
  });
  router.post('/cashfree/sandbox-checkout/verify', limiter, async (req, res) => {
    if (!config.cashfreeSandboxCheckoutAvailable) fail(503, 'SANDBOX_CHECKOUT_UNAVAILABLE', 'Test checkout is temporarily unavailable.');
    const { attemptId } = parse(z.object({ attemptId: uuid }).strict(), req.body);
    const ownerAdminId = await sandboxOwnerAdminId(pool, config);
    if (!ownerAdminId) fail(503, 'SANDBOX_CHECKOUT_UNAVAILABLE', 'Test checkout is not configured for an active administrator.');
    const [owned] = await pool.execute('SELECT a.id FROM cashfree_sandbox_payment_attempts a JOIN cashfree_sandbox_orders o ON o.id=a.sandbox_order_id WHERE a.id=? AND o.created_by_admin_id=? AND LOWER(o.customer_email)=?', [attemptId, ownerAdminId, String(req.user.email).toLowerCase()]);
    if (!owned.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found.');
    return ok(res, await verifySandboxAttempt(pool, provider, attemptId));
  });
  router.post('/cashfree/create-order', limiter, async (req, res) => {
    const { orderId } = parse(z.object({ orderId: uuid }).strict(), req.body);
    return ok(res, await createAttempt(pool, config, provider, orderId, req.user.id), 201);
  });
  router.post('/cashfree/verify', limiter, async (req, res) => {
    const { orderId } = parse(z.object({ orderId: uuid }).strict(), req.body);
    return ok(res, await verifyAttempt(pool, provider, orderId, req.user.id));
  });
  router.get('/orders/:orderId/status', async (req, res) => {
    const orderId = parse(uuid, req.params.orderId);
    const [rows] = await pool.execute('SELECT o.id,o.order_number,o.payment_status,o.status,o.payment_method,a.status attempt_status,a.reconciliation_status FROM account_orders o LEFT JOIN cashfree_payment_attempts a ON a.id=(SELECT a2.id FROM cashfree_payment_attempts a2 WHERE a2.order_id=o.id ORDER BY a2.attempt_number DESC LIMIT 1) WHERE o.id=? AND o.user_id=?', [orderId, req.user.id]);
    if (!rows.length) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
    return ok(res, { orderId, orderNumber: rows[0].order_number, paymentStatus: rows[0].payment_status, orderStatus: rows[0].status, attemptStatus: rows[0].attempt_status || null, reconciliationStatus: rows[0].reconciliation_status || 'Clear' });
  });
  router.post('/orders/:orderId/retry', limiter, async (req, res) => {
    const orderId = parse(uuid, req.params.orderId);
    const result = await verifyAttempt(pool, provider, orderId, req.user.id).catch((error) => {
      if (error.code === 'PAYMENT_NOT_FOUND') return null;
      if (error.status === 503) throw error;
      if (['PAYMENT_RECONCILIATION_REQUIRED', 'PAYMENT_AMOUNT_MISMATCH'].includes(error.code)) throw error;
      return null;
    });
    if (result?.status === 'paid' || result?.status === 'paid_review') return ok(res, result);
    return ok(res, await createAttempt(pool, config, provider, orderId, req.user.id));
  });
  return router;
}

export function cashfreeWebhookRouter(pool, config, provider = createCashfreeProvider(config)) {
  const router = Router();
  router.post('/webhook', async (req, res) => {
    // The dashboard's endpoint test is not a payment notification and has no
    // signature. Return a harmless acknowledgement for this exact sentinel.
    if (isCashfreeDashboardProbe(req.body)) return res.status(200).json({ data: { accepted: true, test: true } });
    const signature = req.get('x-webhook-signature'), timestamp = req.get('x-webhook-timestamp');
    if (!provider.verifyWebhook(signature, timestamp, req.rawBody)) fail(401, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid payment notification.');
    const body = req.body;
    const providerOrderId = body?.data?.order?.order_id || body?.data?.order_id;
    const providerPaymentId = body?.data?.payment?.cf_payment_id || body?.data?.cf_payment_id;
    const eventType = String(body?.type || body?.event || 'UNKNOWN').slice(0, 80);
    if (!providerOrderId || !/^[a-zA-Z0-9_-]{1,100}$/.test(String(providerOrderId))) fail(400, 'WEBHOOK_INVALID', 'Payment notification is invalid.');
    const eventKey = createHash('sha256').update(`${providerOrderId}|${providerPaymentId || ''}|${eventType}|${body?.data?.payment?.payment_status || ''}`).digest('hex');
    const sandbox = config.CASHFREE_ENV === 'sandbox';
    const eventTable = sandbox ? 'cashfree_sandbox_webhook_events' : 'cashfree_webhook_events';
    const attemptTable = sandbox ? 'cashfree_sandbox_payment_attempts' : 'cashfree_payment_attempts';
    const eventSql = `INSERT INTO ${eventTable}(event_key,event_type,provider_order_id,provider_payment_id,status) VALUES(?,?,?,?, 'Received') ON DUPLICATE KEY UPDATE event_key=event_key`;
    await pool.execute(eventSql, [eventKey, eventType, String(providerOrderId), providerPaymentId ? String(providerPaymentId) : null]);
    const [priorEvents] = await pool.execute(`SELECT status FROM ${eventTable} WHERE event_key=?`, [eventKey]);
    if (priorEvents[0]?.status === 'Processed') return res.status(200).json({ data: { accepted: true, duplicate: true } });
    try {
      const [attempts] = await pool.execute(`SELECT id,${sandbox ? 'sandbox_order_id' : 'order_id'} order_id FROM ${attemptTable} WHERE provider_order_id=?`, [String(providerOrderId)]);
      if (!attempts.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment attempt not found.');
      if (sandbox) await verifySandboxAttempt(pool, provider, attempts[0].id);
      else {
        const [orders] = await pool.execute('SELECT user_id FROM account_orders WHERE id=?', [attempts[0].order_id]);
        if (!orders.length) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        await verifyAttempt(pool, provider, attempts[0].order_id, orders[0].user_id, attempts[0].id);
      }
      await pool.execute(`UPDATE ${eventTable} SET status='Processed',processed_at=UTC_TIMESTAMP() WHERE event_key=?`, [eventKey]);
      return res.status(200).json({ data: { accepted: true } });
    } catch (error) {
      await pool.execute(`UPDATE ${eventTable} SET status='Retry' WHERE event_key=?`, [eventKey]).catch(() => {});
      throw error;
    }
  });
  return router;
}

export function adminPaymentRouter(pool, config, provider = createCashfreeProvider(config)) {
  const router = Router();
  const paging = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20), search: z.string().trim().max(100).default(''), status: z.string().trim().max(20).default('') });
  const sandboxLimiter = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (req) => req.admin.id });
  router.get('/sandbox/config', (req, res) => {
    const allowed = config.cashfreeSandboxTestingAvailable && config.cashfreeSandboxTesterAdmins.includes(String(req.admin.email || '').toLowerCase());
    return ok(res, { sandboxTestingEnabled: allowed, environment: allowed ? 'sandbox' : null, amount: allowed ? config.CASHFREE_SANDBOX_TEST_AMOUNT : null, currency: 'INR' });
  });
  router.post('/sandbox/create-order', sandboxLimiter, async (req, res) => {
    requireSandboxAdmin(req, config);
    const { requestId } = parse(z.object({ requestId: uuid }).strict(), req.body);
    return ok(res, await createSandboxAttempt(pool, config, provider, req.admin, requestId), 201);
  });
  router.post('/sandbox/:sandboxOrderId/retry', sandboxLimiter, async (req, res) => {
    requireSandboxAdmin(req, config);
    const sandboxOrderId = parse(uuid, req.params.sandboxOrderId);
    const { requestId } = parse(z.object({ requestId: uuid }).strict(), req.body);
    return ok(res, await createSandboxAttempt(pool, config, provider, req.admin, requestId, sandboxOrderId), 201);
  });
  router.get('/sandbox', async (req, res) => {
    requireSandboxAdmin(req, config);
    const { page, pageSize, status } = parse(paging.pick({ page: true, pageSize: true, status: true }).strict(), req.query);
    const where = status ? ' WHERE a.status=?' : '';
    const params = status ? [status] : [];
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM cashfree_sandbox_payment_attempts a${where}`, params);
    const [rows] = await pool.execute(`SELECT a.id paymentId,a.provider_order_id providerOrderId,a.cashfree_order_id cashfreeOrderId,a.status paymentStatus,a.payment_method paymentMethod,a.reconciliation_status reconciliationStatus,a.amount,a.currency,a.failure_reason failureReason,a.created_at transactionDate,o.id sandboxOrderId,o.test_order_number orderNumber,o.status orderStatus,o.customer_name customerName,o.customer_email customerEmail,COALESCE((SELECT SUM(t.amount) FROM cashfree_sandbox_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Payment' AND t.status='Completed'),0) grossPaid FROM cashfree_sandbox_payment_attempts a JOIN cashfree_sandbox_orders o ON o.id=a.sandbox_order_id${where} ORDER BY a.created_at DESC,a.id DESC LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`, params);
    return ok(res, { items: rows.map((row) => ({ ...row, environment: 'sandbox', testMode: true, amount: String(row.amount), grossPaid: String(row.grossPaid), refunded: '0.00' })), total: Number(count.total), page, pageSize });
  });
  router.post('/sandbox/:paymentId/recheck', sandboxLimiter, async (req, res) => {
    requireSandboxAdmin(req, config);
    const id = parse(uuid, req.params.paymentId);
    return ok(res, await verifySandboxAttempt(pool, provider, id));
  });
  router.get('/', async (req, res) => {
    const { page, pageSize, search, status } = parse(paging, req.query);
    const where = [], values = [];
    if (search) { where.push('(LOCATE(?,o.order_number)>0 OR LOCATE(?,u.name)>0 OR LOCATE(?,u.email)>0 OR LOCATE(?,a.provider_order_id)>0)'); values.push(search, search, search, search); }
    if (status) { where.push('a.status=?'); values.push(status); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const from = ' FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id JOIN users u ON u.id=o.user_id';
    const [[count]] = await pool.execute(`SELECT COUNT(*) total${from}${clause}`, values);
    const [rows] = await pool.execute(`SELECT a.id paymentId,a.provider_order_id providerOrderId,a.cashfree_order_id cashfreeOrderId,a.status paymentStatus,a.payment_method paymentMethod,a.reconciliation_status reconciliationStatus,a.amount,a.currency,a.failure_reason failureReason,a.created_at transactionDate,o.id orderId,o.order_number orderNumber,o.status orderStatus,u.name customerName,u.email customerEmail,COALESCE((SELECT SUM(t.amount) FROM cashfree_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Payment' AND t.status='Completed'),0) grossPaid,COALESCE((SELECT SUM(t.amount) FROM cashfree_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Refund' AND t.status='Completed'),0) refunded${from}${clause} ORDER BY a.created_at DESC,a.id DESC LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`, values);
    return ok(res, { items: rows.map((row) => ({ ...row, amount: String(row.amount), grossPaid: String(row.grossPaid), refunded: String(row.refunded), netPaid: (amountCents(row.grossPaid) - amountCents(row.refunded)).toString() })), total: Number(count.total), page, pageSize, refundsEnabled: false });
  });
  router.get('/refunds/:refundId', async (req, res) => {
    const id = parse(uuid, req.params.refundId);
    const [rows] = await pool.execute("SELECT id,attempt_id attemptId,order_id orderId,provider_reference providerReference,status,amount,currency,transaction_at transactionAt FROM cashfree_payment_transactions WHERE id=? AND kind='Refund'", [id]);
    if (!rows.length) fail(404, 'REFUND_NOT_FOUND', 'Refund not found.');
    return ok(res, { ...rows[0], amount: String(rows[0].amount) });
  });
  router.get('/:paymentId', async (req, res) => {
    const id = parse(uuid, req.params.paymentId);
    const [rows] = await pool.execute('SELECT a.*,o.order_number,u.name customer_name,u.email customer_email FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id JOIN users u ON u.id=o.user_id WHERE a.id=?', [id]);
    if (!rows.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
    const [transactions] = await pool.execute('SELECT kind,status,amount,currency,provider_reference paymentReference,payment_method paymentMethod,transaction_at transactionAt FROM cashfree_payment_transactions WHERE attempt_id=? ORDER BY transaction_at,id', [id]);
    return ok(res, { ...rows[0], transactions: transactions.map((row) => ({ ...row, amount: String(row.amount) })) });
  });
  router.post('/:paymentId/recheck', async (req, res) => {
    const id = parse(uuid, req.params.paymentId);
    const [rows] = await pool.execute('SELECT a.order_id,a.id attempt_id,o.user_id FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.id=?', [id]);
    if (!rows.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
    return ok(res, await verifyAttempt(pool, provider, rows[0].order_id, rows[0].user_id, rows[0].attempt_id));
  });
  router.post('/reconcile', async (req, res) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(25).default(10) }).strict(), req.body || {});
    const [candidates] = await pool.execute("SELECT a.id,a.order_id,o.user_id FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.status IN ('Creating','Pending','Unknown') OR a.reconciliation_status='Review' ORDER BY a.updated_at ASC LIMIT ?", [limit]);
    const results = [];
    for (const candidate of candidates) {
      try { results.push({ paymentId: candidate.id, ...(await verifyAttempt(pool, provider, candidate.order_id, candidate.user_id, candidate.id)) }); }
      catch (error) { results.push({ paymentId: candidate.id, status: 'error', errorCode: error.code || 'RECONCILIATION_FAILED' }); }
    }
    return ok(res, { checked: results.length, results });
  });
  router.post('/:paymentId/refund', async (_req, _res) => fail(403, 'REFUNDS_DISABLED', 'Refund execution is disabled pending merchant operational approval.'));
  return router;
}
