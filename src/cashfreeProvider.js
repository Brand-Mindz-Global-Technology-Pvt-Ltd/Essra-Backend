import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

export class CashfreeError extends Error {
  constructor(message, status = 502, providerCode = 'CASHFREE_UNAVAILABLE') {
    super(message);
    this.name = 'CashfreeError';
    this.status = status;
    this.providerCode = providerCode;
  }
}

export function createCashfreeProvider(config, fetchImpl = (...args) => fetch(...args)) {
  const base = config.cashfreeBaseUrl;
  const timeoutMs = 12000;

  async function request(method, path, { body, idempotencyKey } = {}) {
    if (!config.cashfreeConfigured) throw new CashfreeError('Cashfree is not configured.', 503, 'PAYMENT_NOT_CONFIGURED');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-api-version': config.CASHFREE_API_VERSION,
          'x-client-id': config.CASHFREE_CLIENT_ID,
          'x-client-secret': config.CASHFREE_CLIENT_SECRET,
          'x-request-id': randomUUID(),
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let payload = null;
      try { payload = await response.json(); } catch { /* Ignore non-JSON provider error bodies. */ }
      if (!response.ok) {
        const code = typeof payload?.code === 'string' ? payload.code : 'CASHFREE_REQUEST_FAILED';
        throw new CashfreeError('The payment provider could not complete the request.', response.status >= 500 || response.status === 429 ? 503 : 502, code);
      }
      return payload;
    } catch (error) {
      if (error instanceof CashfreeError) throw error;
      throw new CashfreeError('The payment provider could not be reached.', 503, 'CASHFREE_NETWORK_ERROR');
    } finally { clearTimeout(timer); }
  }

  return Object.freeze({
    createOrder: (body, idempotencyKey) => request('POST', '/orders', { body, idempotencyKey }),
    getOrder: (providerOrderId) => request('GET', `/orders/${encodeURIComponent(providerOrderId)}`),
    getPayments: (providerOrderId) => request('GET', `/orders/${encodeURIComponent(providerOrderId)}/payments`),
    listRefunds: (providerOrderId) => request('GET', `/orders/${encodeURIComponent(providerOrderId)}/refunds`),
    createRefund: (providerOrderId, body, idempotencyKey) => request('POST', `/orders/${encodeURIComponent(providerOrderId)}/refunds`, { body, idempotencyKey }),
    getRefund: (providerOrderId, refundId) => request('GET', `/orders/${encodeURIComponent(providerOrderId)}/refunds/${encodeURIComponent(refundId)}`),
    verifyWebhook(signature, timestamp, rawBody) {
      const webhookSecret = config.CASHFREE_WEBHOOK_SECRET || config.CASHFREE_CLIENT_SECRET;
      if (!webhookSecret || typeof signature !== 'string' || typeof timestamp !== 'string' || !Buffer.isBuffer(rawBody)) return false;
      const expected = createHmac('sha256', webhookSecret).update(timestamp).update(rawBody).digest();
      let supplied;
      try { supplied = Buffer.from(signature, 'base64'); } catch { return false; }
      return supplied.length === expected.length && timingSafeEqual(supplied, expected);
    },
  });
}
