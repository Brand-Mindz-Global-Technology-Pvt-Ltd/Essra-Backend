import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { parse, ok, fail } from '../http.js';
import { transaction } from '../db.js';
import { minorUnits, decimalAmount } from '../financialAmounts.js';
import { CashfreeError, createCashfreeProvider } from '../cashfreeProvider.js';
import { cashfreeCustomerPaymentUnavailableReason, cashfreeCustomerPaymentsAvailableFor } from '../config.js';
import { publicOrderNumber } from '../orderNumber.js';

const uuid = z.string().uuid();
const amountCents = (value) => {
  try {
    return minorUnits(String(value));
  } catch {
    return -1n;
  }
};
const cashfreeEnabled = cashfreeCustomerPaymentsAvailableFor;
const checkoutPaymentModes = Object.freeze({
  upi: "upi",
  netbanking: "nb",
  wallets: "app",
});
const safeReason = (value) =>
  String(value || "")
    .replace(/[^a-zA-Z0-9 _.-]/g, "")
    .slice(0, 180) || "Payment not completed";
// Cashfree's dashboard connectivity probe is a non-payment WEBHOOK envelope.
// Acknowledge only its documented/reported sentinel payload; never infer a
// payment from this request or write it to the payment/event ledgers.
const isCashfreeDashboardProbe = (body) =>
  body?.type === "WEBHOOK" &&
  typeof body.event_time === "string" &&
  Number.isFinite(Date.parse(body.event_time)) &&
  body.data?.test_object?.test_key === "test_value" &&
  Object.keys(body).sort().join(",") === "data,event_time,type" &&
  Object.keys(body.data || {}).join(",") === "test_object" &&
  Object.keys(body.data.test_object || {})
    .sort()
    .join(",") === "test_key";

async function ownedOrder(db, orderId, userId, lock = false) {
  const [rows] = await db.execute(
    `SELECT id,user_id,order_number,public_order_number,status,currency,total,payment_status,payment_method,payment_environment,shipping_address FROM account_orders WHERE id=? AND user_id=?${lock ? " FOR UPDATE" : ""}`,
    [orderId, userId],
  );
  if (!rows.length) fail(404, "ORDER_NOT_FOUND", "Order not found.");
  return rows[0];
}

async function createAttempt(
  pool,
  config,
  provider,
  orderId,
  user,
  checkoutMode = null,
) {
  const userId = user?.id;
  const providerPaymentMode = checkoutMode
    ? checkoutPaymentModes[checkoutMode]
    : null;
  if (!cashfreeEnabled(config, user))
    fail(
      503,
      "ONLINE_PAYMENT_UNAVAILABLE",
      "Online payment is currently unavailable for this account. Please try again later.",
    );
  const selected = await transaction(pool, async (db) => {
    const order = await ownedOrder(db, orderId, userId, true);
    if (order.currency !== "INR")
      fail(
        422,
        "UNSUPPORTED_CURRENCY",
        "Cashfree checkout is currently available for INR orders only.",
      );
    if (order.payment_method !== "cashfree")
      fail(
        409,
        "PAYMENT_METHOD_MISMATCH",
        "This order was not created for online payment.",
      );
    if (
      ["paid", "test_paid"].includes(String(order.payment_status).toLowerCase())
    )
      return { paid: true, order };
    if (order.payment_environment !== config.CASHFREE_ENV)
      fail(
        409,
        "PAYMENT_ENVIRONMENT_MISMATCH",
        "This order belongs to a different or unknown Cashfree environment and cannot be retried with the active credentials.",
      );
    if (
      ["cancelled", "canceled", "refunded"].includes(
        String(order.status).toLowerCase(),
      )
    )
      fail(409, "ORDER_CLOSED", "This order is closed and cannot be paid.");
    const [existingRows] = await db.execute(
      "SELECT * FROM cashfree_payment_attempts WHERE order_id=? AND status IN ('Creating','Pending','Unknown') ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE",
      [orderId],
    );
    if (existingRows.length) {
      const current = existingRows[0];
      if (current.status === "Unknown" || current.status === "Creating")
        fail(
          409,
          "PAYMENT_RECONCILIATION_PENDING",
          "Payment setup is being checked. Please wait before trying again.",
        );
      if (current.status === "Pending") {
        if (
          current.session_expires_at &&
          new Date(current.session_expires_at).getTime() <= Date.now()
        )
          fail(
            409,
            "PAYMENT_RECONCILIATION_PENDING",
            "The previous payment session expired. Check its status before retrying.",
          );
        if (
          providerPaymentMode &&
          current.payment_method !== providerPaymentMode
        )
          fail(
            409,
            "PAYMENT_METHOD_LOCKED",
            "A payment session already exists for this order. Complete or check that session before choosing another payment method.",
          );
        return { order, attempt: current, reused: true };
      }
    }
    const [[number]] = await db.execute(
      "SELECT COALESCE(MAX(attempt_number),0)+1 nextAttempt FROM cashfree_payment_attempts WHERE order_id=?",
      [orderId],
    );
    const id = randomUUID(),
      providerOrderId = `essra_${randomUUID().replaceAll("-", "")}`,
      idempotencyKey = randomUUID();
    await db.execute(
      "INSERT INTO cashfree_payment_attempts(id,order_id,provider_order_id,idempotency_key,attempt_number,amount,currency,payment_environment,status,payment_method) VALUES(?,?,?,?,?,?,?,?, 'Creating',?)",
      [
        id,
        orderId,
        providerOrderId,
        idempotencyKey,
        number.nextAttempt,
        order.total,
        order.currency,
        order.payment_environment,
        providerPaymentMode,
      ],
    );
    if (
      ["failed", "cancelled"].includes(
        String(order.payment_status).toLowerCase(),
      )
    )
      await db.execute(
        "UPDATE account_orders SET payment_status='unpaid' WHERE id=? AND user_id=?",
        [orderId, userId],
      );
    return {
      order,
      attempt: {
        id,
        order_id: orderId,
        provider_order_id: providerOrderId,
        idempotency_key: idempotencyKey,
        amount: order.total,
        currency: order.currency,
      },
      reused: false,
    };
  });
  if (selected.paid)
    return {
      status:
        selected.order.payment_environment === "sandbox" ? "paid_test" : "paid",
      testMode: selected.order.payment_environment === "sandbox",
      orderId,
      orderNumber: publicOrderNumber(
        selected.order.public_order_number,
        selected.order.order_number,
      ),
    };
  if (selected.reused)
    return {
      status: selected.attempt.status,
      attemptId: selected.attempt.id,
      paymentSessionId: selected.attempt.payment_session_id,
      environment: selected.attempt.payment_environment,
    };

  const address =
    typeof selected.order.shipping_address === "string"
      ? JSON.parse(selected.order.shipping_address)
      : selected.order.shipping_address || {};
  const returnUrl = new URL(config.CASHFREE_RETURN_URL);
  returnUrl.searchParams.set("orderId", orderId);
  try {
    const response = await provider.createOrder(
      {
        order_id: selected.attempt.provider_order_id,
        order_amount: Number(amountCents(selected.order.total)) / 100,
        order_currency: selected.order.currency,
        customer_details: {
          customer_id: userId,
          customer_name: String(
            address.recipient || address.name || "ESSRA customer",
          ).slice(0, 120),
          customer_email: String(address.email || "").slice(0, 254),
          customer_phone: String(address.phone || "")
            .replace(/[^+\d]/g, "")
            .slice(0, 16),
        },
        order_meta: {
          return_url: returnUrl.toString(),
          notify_url: config.CASHFREE_NOTIFY_URL,
          ...(providerPaymentMode
            ? { payment_methods: providerPaymentMode }
            : {}),
        },
        order_note:
          `ESSRA order ${publicOrderNumber(selected.order.public_order_number, selected.order.order_number)}`.slice(
            0,
            250,
          ),
      },
      selected.attempt.idempotency_key,
    );
    if (
      !response?.payment_session_id ||
      response?.order_id !== selected.attempt.provider_order_id
    )
      throw new Error("Invalid Cashfree response");
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET cashfree_order_id=?,payment_session_id=?,session_expires_at=?,status='Pending' WHERE id=? AND status IN ('Creating','Unknown')",
      [
        String(response.cf_order_id || ""),
        response.payment_session_id,
        response.order_expiry_time
          ? new Date(response.order_expiry_time)
          : null,
        selected.attempt.id,
      ],
    );
    return {
      status: "Pending",
      attemptId: selected.attempt.id,
      paymentSessionId: response.payment_session_id,
      environment: selected.order.payment_environment,
    };
  } catch (error) {
    const unknown = error.status === 503;
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET status=?,failure_reason=? WHERE id=?",
      [
        unknown ? "Unknown" : "Failed",
        safeReason(error.providerCode || error.message),
        selected.attempt.id,
      ],
    );
    throw error;
  }
}

async function verifyAttempt(
  pool,
  config,
  provider,
  orderId,
  userId,
  attemptId = null,
) {
  const [rows] = await pool.execute(
    `SELECT a.*,o.user_id,o.order_number,o.public_order_number,o.status order_status,o.currency order_currency,o.total FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.order_id=? AND o.user_id=?${attemptId ? " AND a.id=?" : ""} ORDER BY a.attempt_number DESC LIMIT 1`,
    attemptId ? [orderId, userId, attemptId] : [orderId, userId],
  );
  if (!rows.length)
    fail(404, "PAYMENT_NOT_FOUND", "Payment attempt not found.");
  const attempt = rows[0];
  if (attempt.status === "Paid")
    return {
      status: attempt.payment_environment === "sandbox" ? "paid_test" : "paid",
      testMode: attempt.payment_environment === "sandbox",
      orderId,
      orderNumber: publicOrderNumber(
        attempt.public_order_number,
        attempt.order_number,
      ),
    };
  if (attempt.payment_environment !== config.CASHFREE_ENV)
    fail(
      409,
      "PAYMENT_ENVIRONMENT_NOT_ACTIVE",
      "This payment belongs to a different Cashfree environment and cannot be reconciled with the currently active credentials.",
    );
  let providerOrder, payments;
  try {
    [providerOrder, payments] = await Promise.all([
      provider.getOrder(attempt.provider_order_id),
      provider.getPayments(attempt.provider_order_id),
    ]);
  } catch (error) {
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET reconciliation_status='Review',status=IF(status='Paid',status,'Unknown') WHERE id=?",
      [attempt.id],
    );
    throw error;
  }
  if (providerOrder?.order_status !== "PAID") {
    const cancelled =
      ["TERMINATED", "CANCELLED", "CANCELED"].includes(
        providerOrder?.order_status,
      ) ||
      (Array.isArray(payments) &&
        payments.some((p) =>
          ["USER_DROPPED", "CANCELLED", "CANCELED"].includes(p.payment_status),
        ));
    const next =
      providerOrder?.order_status === "EXPIRED"
        ? "Expired"
        : cancelled
          ? "Failed"
          : Array.isArray(payments) &&
              payments.some((p) => p.payment_status === "FAILED")
            ? "Failed"
            : "Pending";
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET status=IF(status='Paid',status,?),failure_reason=IF(?='Failed',?,failure_reason) WHERE id=?",
      [
        next,
        next,
        cancelled
          ? "Payment cancelled or dropped by customer"
          : "Payment failed",
        attempt.id,
      ],
    );
    if (next === "Failed" || next === "Expired")
      await pool.execute(
        "UPDATE account_orders SET payment_status=? WHERE id=? AND user_id=? AND LOWER(payment_status) NOT IN ('paid','test_paid')",
        [cancelled ? "cancelled" : "failed", orderId, userId],
      );
    return {
      status: cancelled ? "cancelled" : next.toLowerCase(),
      orderId,
      orderNumber: publicOrderNumber(
        attempt.public_order_number,
        attempt.order_number,
      ),
    };
  }
  const successful = (Array.isArray(payments) ? payments : []).filter(
    (payment) =>
      payment.payment_status === "SUCCESS" && payment.is_captured !== false,
  );
  if (!successful.length) {
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET reconciliation_status='Review' WHERE id=?",
      [attempt.id],
    );
    fail(
      409,
      "PAYMENT_RECONCILIATION_REQUIRED",
      "The provider reports a paid order without a verified captured payment. Support review is required.",
    );
  }
  const paid = successful.find(
    (payment) =>
      amountCents(payment.payment_amount) === amountCents(attempt.amount) &&
      payment.payment_currency === attempt.currency &&
      payment.order_currency === attempt.currency &&
      amountCents(payment.order_amount) === amountCents(attempt.amount),
  );
  if (!paid) {
    await pool.execute(
      "UPDATE cashfree_payment_attempts SET reconciliation_status='Review' WHERE id=?",
      [attempt.id],
    );
    fail(
      409,
      "PAYMENT_AMOUNT_MISMATCH",
      "The payment amount or currency needs a manual reconciliation review.",
    );
  }
  const result = await transaction(pool, async (db) => {
    const [locked] = await db.execute(
      "SELECT id,user_id,status,fulfillment_status,payment_status,payment_environment,total,currency,coupon_code,discount_amount FROM account_orders WHERE id=? AND user_id=? FOR UPDATE",
      [orderId, userId],
    );
    if (!locked.length) fail(404, "ORDER_NOT_FOUND", "Order not found.");
    const [lockedAttempts] = await db.execute(
      "SELECT * FROM cashfree_payment_attempts WHERE id=? FOR UPDATE",
      [attempt.id],
    );
    if (!lockedAttempts.length)
      fail(404, "PAYMENT_NOT_FOUND", "Payment attempt not found.");
    const [existing] = await db.execute(
      "SELECT id FROM cashfree_payment_transactions WHERE provider_reference=? AND kind='Payment'",
      [String(paid.cf_payment_id)],
    );
    if (!existing.length) {
      await db.execute(
        "INSERT INTO cashfree_payment_transactions(id,attempt_id,order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Payment','Completed',?,?,?,?)",
        [
          randomUUID(),
          attempt.id,
          orderId,
          String(paid.cf_payment_id),
          paid.payment_amount,
          paid.payment_currency,
          String(paid.payment_group || "").slice(0, 80) || null,
          new Date(
            paid.payment_completion_time || paid.payment_time || Date.now(),
          ),
        ],
      );
    }
    const late = ["cancelled", "canceled"].includes(
      String(locked[0].status).toLowerCase(),
    );
    const [otherPaid] = await db.execute(
      "SELECT id FROM cashfree_payment_transactions WHERE order_id=? AND kind='Payment' AND status='Completed' AND provider_reference<>?",
      [orderId, String(paid.cf_payment_id)],
    );
    const totalMismatch =
      amountCents(locked[0].total) !== amountCents(paid.payment_amount) ||
      locked[0].currency !== paid.payment_currency;
    await db.execute(
      "UPDATE cashfree_payment_attempts SET status='Paid',cashfree_order_id=?,payment_method=?,verified_at=UTC_TIMESTAMP(),reconciliation_status=? WHERE id=?",
      [
        String(providerOrder.cf_order_id || attempt.cashfree_order_id || ""),
        String(paid.payment_group || "").slice(0, 80) || null,
        late || otherPaid.length || totalMismatch ? "Review" : "Clear",
        attempt.id,
      ],
    );
    if (totalMismatch)
      return {
        status: "paid_review",
        orderId,
        orderNumber: publicOrderNumber(
          attempt.public_order_number,
          attempt.order_number,
        ),
      };
    if (
      attempt.payment_environment === "production" &&
      locked[0].coupon_code &&
      Number(locked[0].discount_amount) > 0
    ) {
      const [redemptions] = await db.execute(
        "SELECT order_id FROM coupon_redemptions WHERE order_id=? FOR UPDATE",
        [orderId],
      );
      if (!redemptions.length) {
        const [coupons] = await db.execute(
          "SELECT id FROM coupons WHERE code=? LIMIT 1 FOR UPDATE",
          [locked[0].coupon_code],
        );
        if (coupons.length) {
          await db.execute(
            "INSERT INTO coupon_redemptions(order_id,coupon_id,user_id,discount_amount) VALUES(?,?,?,?)",
            [
              orderId,
              coupons[0].id,
              locked[0].user_id,
              locked[0].discount_amount,
            ],
          );
          await db.execute(
            "UPDATE coupons SET redeemed_count=redeemed_count+1 WHERE id=?",
            [coupons[0].id],
          );
        }
      }
    }
    const paidStatus =
      attempt.payment_environment === "sandbox" ? "test_paid" : "paid";
    if (!late && attempt.payment_environment === "production")
      await db.execute(
        "UPDATE account_orders SET payment_status=?,payment_method='cashfree',status=IF(LOWER(status)='pending','confirmed',status),fulfillment_status=IF(fulfillment_status='pending','confirmed',fulfillment_status) WHERE id=?",
        [paidStatus, orderId],
      );
    if (!late && attempt.payment_environment === "production" && locked[0].fulfillment_status === "pending")
      await db.execute(
        "INSERT INTO account_order_fulfillment_events(id,order_id,previous_status,fulfillment_status,note) VALUES(?,?,'pending','confirmed','Payment confirmed')",
        [randomUUID(), orderId],
      );
    else
      await db.execute(
        "UPDATE account_orders SET payment_status=?,payment_method='cashfree' WHERE id=?",
        [paidStatus, orderId],
      );
    return {
      status:
        late || otherPaid.length
          ? "paid_review"
          : attempt.payment_environment === "sandbox"
            ? "paid_test"
            : "paid",
      testMode: attempt.payment_environment === "sandbox",
      orderId,
      orderNumber: publicOrderNumber(
        attempt.public_order_number,
        attempt.order_number,
      ),
    };
  });
  return result;
}

export function customerPaymentRouter(
  pool,
  config,
  provider = createCashfreeProvider(config),
) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => req.user.id,
  });
  router.get("/config", (req, res) => {
    const enabled = cashfreeEnabled(config, req.user);
    const availabilityReason = cashfreeCustomerPaymentUnavailableReason(
      config,
      req.user,
    );
    const messages = {
      payments_disabled:
        "Online payment is currently disabled. No order can be placed until online checkout is available.",
      configuration_incomplete:
        "Online payment setup is incomplete. No order can be placed until setup is complete.",
      payments_unavailable:
        "Online payment is temporarily unavailable. Please try again later.",
    };
    return ok(res, {
      cashfreeEnabled: enabled,
      environment: enabled ? config.CASHFREE_ENV : null,
      currency: "INR",
      availabilityReason,
      message: messages[availabilityReason] || null,
    });
  });
  router.post("/cashfree/create-order", limiter, async (req, res) => {
    const { orderId, paymentMode } = parse(
      z
        .object({
          orderId: uuid,
          paymentMode: z.enum(["upi", "netbanking", "wallets"]).default("upi"),
        })
        .strict(),
      req.body,
    );
    return ok(
      res,
      await createAttempt(
        pool,
        config,
        provider,
        orderId,
        req.user,
        paymentMode,
      ),
      201,
    );
  });
  router.post("/cashfree/verify", limiter, async (req, res) => {
    const { orderId } = parse(z.object({ orderId: uuid }).strict(), req.body);
    return ok(
      res,
      await verifyAttempt(pool, config, provider, orderId, req.user.id),
    );
  });
  router.get("/orders/:orderId/status", async (req, res) => {
    const orderId = parse(uuid, req.params.orderId);
    const [rows] = await pool.execute(
      "SELECT o.id,o.order_number,o.public_order_number,o.payment_status,o.payment_environment,o.status,o.payment_method,a.status attempt_status,a.reconciliation_status FROM account_orders o LEFT JOIN cashfree_payment_attempts a ON a.id=(SELECT a2.id FROM cashfree_payment_attempts a2 WHERE a2.order_id=o.id ORDER BY a2.attempt_number DESC LIMIT 1) WHERE o.id=? AND o.user_id=? AND COALESCE(o.payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(o.payment_status,''))<>'test_paid'",
      [orderId, req.user.id],
    );
    if (!rows.length) fail(404, "ORDER_NOT_FOUND", "Order not found.");
    return ok(res, {
      orderId,
      orderNumber: publicOrderNumber(
        rows[0].public_order_number,
        rows[0].order_number,
      ),
      paymentStatus: rows[0].payment_status,
      paymentEnvironment: rows[0].payment_environment,
      testPayment: rows[0].payment_environment === "sandbox",
      orderStatus: rows[0].status,
      attemptStatus: rows[0].attempt_status || null,
      reconciliationStatus: rows[0].reconciliation_status || "Clear",
    });
  });
  router.post("/orders/:orderId/retry", limiter, async (req, res) => {
    const orderId = parse(uuid, req.params.orderId);
    if (!cashfreeEnabled(config, req.user))
      fail(
        503,
        "ONLINE_PAYMENT_UNAVAILABLE",
        "Online payments are temporarily unavailable for this account.",
      );
    const result = await verifyAttempt(
      pool,
      config,
      provider,
      orderId,
      req.user.id,
    ).catch((error) => {
      if (error.code === "PAYMENT_NOT_FOUND") return null;
      if (error.status === 503) throw error;
      if (
        ["PAYMENT_RECONCILIATION_REQUIRED", "PAYMENT_AMOUNT_MISMATCH"].includes(
          error.code,
        )
      )
        throw error;
      return null;
    });
    if (
      result?.status === "paid" ||
      result?.status === "paid_test" ||
      result?.status === "paid_review"
    )
      return ok(res, result);
    return ok(
      res,
      await createAttempt(pool, config, provider, orderId, req.user),
    );
  });
  return router;
}

const mapRefundGatewayStatus = (gatewayResponse) => {
  const rawStatus = String(gatewayResponse?.refund_status || "").toUpperCase();
  if (rawStatus === "SUCCESS") return { rawStatus, nextStatus: "Completed" };
  if (["CANCELLED", "FAILED", "REJECTED"].includes(rawStatus)) {
    return { rawStatus, nextStatus: "Failed" };
  }
  return { rawStatus, nextStatus: "Pending" };
};

async function syncOrderRefundState(
  pool,
  { refundId, orderId, fallbackRef, gatewayResponse },
) {
  const { rawStatus, nextStatus } = mapRefundGatewayStatus(gatewayResponse);
  // Keep merchant refund_id while Pending so GET /orders/:orderId/refunds/:refundId stays queryable.
  const providerReference =
    nextStatus === "Pending"
      ? String(fallbackRef).slice(0, 100)
      : String(
          gatewayResponse?.cf_refund_id ||
            gatewayResponse?.refund_id ||
            fallbackRef,
        ).slice(0, 100);
  const txTime = gatewayResponse?.processed_at || gatewayResponse?.created_at;
  const transactionAt =
    txTime && Number.isFinite(Date.parse(txTime)) ? new Date(txTime) : new Date();

  await transaction(pool, async (db) => {
    await db.execute(
      "UPDATE cashfree_payment_transactions SET status=?,provider_reference=?,transaction_at=? WHERE id=?",
      [nextStatus, providerReference, transactionAt, refundId],
    );
    if (nextStatus === "Completed") {
      const [[orderTotals]] = await db.execute(
        `SELECT
           COALESCE(SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END),0) paid,
           COALESCE(SUM(CASE WHEN kind='Refund' AND status='Completed' THEN amount ELSE 0 END),0) refunded
         FROM (
           SELECT kind,status,amount FROM cashfree_payment_transactions WHERE order_id=?
           UNION ALL
           SELECT kind,status,amount FROM order_financial_records WHERE order_id=?
         ) t`,
        [orderId, orderId],
      );
      const totalPaid = amountCents(orderTotals.paid);
      const totalRefunded = amountCents(orderTotals.refunded);
      if (totalPaid > 0n && totalRefunded >= totalPaid) {
        await db.execute(
          "UPDATE account_orders SET payment_status='refunded' WHERE id=?",
          [orderId],
        );
      } else if (totalRefunded > 0n) {
        await db.execute(
          "UPDATE account_orders SET payment_status='partially_refunded' WHERE id=?",
          [orderId],
        );
      }
    }
  });

  return { rawStatus, nextStatus, providerReference, transactionAt };
}

export function cashfreeWebhookRouter(
  pool,
  config,
  provider = createCashfreeProvider(config),
) {
  const router = Router();
  router.post("/webhook", async (req, res) => {
    // The dashboard's endpoint test is not a payment notification and has no
    // signature. Return a harmless acknowledgement for this exact sentinel.
    if (isCashfreeDashboardProbe(req.body))
      return res.status(200).json({ data: { accepted: true, test: true } });
    const signature = req.get("x-webhook-signature"),
      timestamp = req.get("x-webhook-timestamp");
    if (!provider.verifyWebhook(signature, timestamp, req.rawBody))
      fail(401, "WEBHOOK_SIGNATURE_INVALID", "Invalid payment notification.");
    const body = req.body;
    const refundData = body?.data?.refund;
    const eventType = String(body?.type || body?.event || "UNKNOWN").slice(
      0,
      80,
    );
    const isRefundWebhook =
      eventType === "REFUND_STATUS_WEBHOOK" || Boolean(refundData);
    const providerOrderId =
      body?.data?.order?.order_id || refundData?.order_id || body?.data?.order_id;
    const providerPaymentId =
      body?.data?.payment?.cf_payment_id ||
      refundData?.cf_payment_id ||
      refundData?.cf_refund_id ||
      body?.data?.cf_payment_id;
    if (
      !providerOrderId ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(String(providerOrderId))
    )
      fail(400, "WEBHOOK_INVALID", "Payment notification is invalid.");
    const eventFingerprint = isRefundWebhook
      ? `${providerOrderId}|${refundData?.refund_id || providerPaymentId || ""}|${eventType}|${refundData?.refund_status || ""}`
      : `${providerOrderId}|${providerPaymentId || ""}|${eventType}|${body?.data?.payment?.payment_status || ""}`;
    const eventKey = createHash("sha256")
      .update(eventFingerprint)
      .digest("hex");
    const eventTable = "cashfree_webhook_events";
    const eventSql = `INSERT INTO cashfree_webhook_events(event_key,event_type,provider_order_id,provider_payment_id,status) VALUES(?,?,?,?, 'Received') ON DUPLICATE KEY UPDATE event_key=event_key`;
    await pool.execute(eventSql, [
      eventKey,
      eventType,
      String(providerOrderId),
      providerPaymentId ? String(providerPaymentId) : null,
    ]);
    const [priorEvents] = await pool.execute(
      `SELECT status FROM ${eventTable} WHERE event_key=?`,
      [eventKey],
    );
    if (priorEvents[0]?.status === "Processed")
      return res
        .status(200)
        .json({ data: { accepted: true, duplicate: true } });
    try {
      const [attempts] = await pool.execute(
        "SELECT id,order_id,currency FROM cashfree_payment_attempts WHERE provider_order_id=?",
        [String(providerOrderId)],
      );
      if (!attempts.length)
        fail(404, "PAYMENT_NOT_FOUND", "Payment attempt not found.");
      if (isRefundWebhook) {
        const merchantRefundId = String(refundData?.refund_id || "").trim();
        const cashfreeRefundId = String(refundData?.cf_refund_id || "").trim();
        const lookupRefundId = merchantRefundId || cashfreeRefundId;
        if (!lookupRefundId)
          fail(400, "WEBHOOK_INVALID", "Refund notification is invalid.");
        const verifiedRefund = await provider.getRefund(
          String(providerOrderId),
          lookupRefundId,
        );
        let [refundRows] = await pool.execute(
          "SELECT id,order_id,provider_reference FROM cashfree_payment_transactions WHERE attempt_id=? AND kind='Refund' AND provider_reference IN (?,?) LIMIT 1",
          [
            attempts[0].id,
            merchantRefundId.slice(0, 100),
            cashfreeRefundId.slice(0, 100),
          ],
        );
        if (!refundRows.length) {
          // Cashfree dashboard refunds have no application reservation. Persist
          // the verified provider refund so the order, ledger and admin view
          // stay in sync with the money actually returned to the customer.
          const amount = verifiedRefund?.refund_amount ?? refundData?.refund_amount;
          if (amount == null || amountCents(amount) <= 0n)
            fail(400, "WEBHOOK_INVALID", "Refund amount is missing.");
          const reference = String(
            merchantRefundId || cashfreeRefundId,
          ).slice(0, 100);
          const refundId = randomUUID();
          await pool.execute(
            "INSERT INTO cashfree_payment_transactions(id,attempt_id,order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Refund','Pending',?,?,NULL,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE provider_reference=VALUES(provider_reference)",
            [
              refundId,
              attempts[0].id,
              attempts[0].order_id,
              reference,
              decimalAmount(amountCents(amount)),
              attempts[0].currency,
            ],
          );
          [refundRows] = await pool.execute(
            "SELECT id,order_id,provider_reference FROM cashfree_payment_transactions WHERE attempt_id=? AND kind='Refund' AND provider_reference=? LIMIT 1",
            [attempts[0].id, reference],
          );
        }
        await syncOrderRefundState(pool, {
          refundId: refundRows[0].id,
          orderId: refundRows[0].order_id,
          fallbackRef: merchantRefundId || cashfreeRefundId,
          gatewayResponse: verifiedRefund,
        });
      } else {
        const [orders] = await pool.execute(
          "SELECT user_id FROM account_orders WHERE id=?",
          [attempts[0].order_id],
        );
        if (!orders.length) fail(404, "ORDER_NOT_FOUND", "Order not found.");
        await verifyAttempt(
          pool,
          config,
          provider,
          attempts[0].order_id,
          orders[0].user_id,
          attempts[0].id,
        );
      }
      await pool.execute(
        `UPDATE ${eventTable} SET status='Processed',processed_at=UTC_TIMESTAMP() WHERE event_key=?`,
        [eventKey],
      );
      return res.status(200).json({ data: { accepted: true } });
    } catch (error) {
      await pool
        .execute(`UPDATE ${eventTable} SET status='Retry' WHERE event_key=?`, [
          eventKey,
        ])
        .catch(() => {});
      throw error;
    }
  });
  return router;
}

export function adminPaymentRouter(
  pool,
  config,
  provider = createCashfreeProvider(config),
) {
  const router = Router();
  const paging = z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().trim().max(100).default(""),
    status: z.string().trim().max(20).default(""),
  });
  router.get("/", async (req, res) => {
    const { page, pageSize, search, status } = parse(paging, req.query);
    const where = ["a.payment_environment<>'sandbox'"], values = [];
    if (search) { where.push("(LOCATE(?,CONCAT('ESSRA-',LPAD(o.public_order_number,6,'0')))>0 OR LOCATE(?,o.order_number)>0 OR LOCATE(?,u.name)>0 OR LOCATE(?,u.email)>0 OR LOCATE(?,CONVERT(a.provider_order_id USING utf8mb4))>0)"); values.push(search, search, search, search, search); }
    if (status) { where.push('a.status=?'); values.push(status); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const from = ' FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id JOIN users u ON u.id=o.user_id';
    const [[count]] = await pool.execute(`SELECT COUNT(*) total${from}${clause}`, values);
    const [rows] = await pool.execute(`SELECT a.id paymentId,a.provider_order_id providerOrderId,a.cashfree_order_id cashfreeOrderId,a.payment_environment paymentEnvironment,a.status paymentStatus,a.payment_method paymentMethod,a.reconciliation_status reconciliationStatus,a.amount,a.currency,a.failure_reason failureReason,a.created_at transactionDate,o.id orderId,o.order_number legacyOrderNumber,o.public_order_number,o.status orderStatus,u.name customerName,u.email customerEmail,COALESCE((SELECT SUM(t.amount) FROM cashfree_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Payment' AND t.status='Completed'),0) grossPaid,COALESCE((SELECT SUM(t.amount) FROM cashfree_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Refund' AND t.status='Completed'),0) refunded,COALESCE((SELECT SUM(t.amount) FROM cashfree_payment_transactions t WHERE t.attempt_id=a.id AND t.kind='Refund' AND t.status='Pending'),0) pendingRefunded${from}${clause} ORDER BY a.created_at DESC,a.id DESC LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`, values);
    return ok(res, { items: rows.map((row) => ({ ...row, orderNumber: publicOrderNumber(row.public_order_number, row.legacyOrderNumber), testPayment: row.paymentEnvironment === 'sandbox', amount: String(row.amount), grossPaid: String(row.grossPaid), refunded: String(row.refunded), pendingRefunded: String(row.pendingRefunded ?? '0.00'), netPaid: (amountCents(row.grossPaid) - amountCents(row.refunded)).toString() })), total: Number(count.total), page, pageSize, refundsEnabled: config.CASHFREE_REFUNDS_ENABLED === 'true' });
  });
  router.get("/refunds/:refundId", async (req, res) => {
    const id = parse(uuid, req.params.refundId);
    const [rows] = await pool.execute(
      "SELECT t.id,t.attempt_id attemptId,t.order_id orderId,t.provider_reference providerReference,t.status,t.amount,t.currency,t.transaction_at transactionAt,a.provider_order_id providerOrderId FROM cashfree_payment_transactions t JOIN cashfree_payment_attempts a ON a.id=t.attempt_id WHERE t.id=? AND t.kind='Refund'",
      [id],
    );
    if (!rows.length) fail(404, "REFUND_NOT_FOUND", "Refund not found.");
    let current = rows[0];
    if (
      current.status === "Pending" &&
      config.cashfreeConfigured &&
      /^[a-zA-Z0-9_-]{1,100}$/.test(String(current.providerReference || "")) &&
      current.providerOrderId
    ) {
      try {
        const verified = await provider.getRefund(
          current.providerOrderId,
          current.providerReference,
        );
        const synced = await syncOrderRefundState(pool, {
          refundId: current.id,
          orderId: current.orderId,
          fallbackRef: current.providerReference,
          gatewayResponse: verified,
        });
        current = {
          ...current,
          status: synced.nextStatus,
          providerReference: synced.providerReference,
          transactionAt: synced.transactionAt,
        };
      } catch {
        // Return last stored status if Cashfree is temporarily unreachable.
      }
    }
    const { providerOrderId: _omit, ...refundView } = current;
    return ok(res, { ...refundView, amount: String(refundView.amount) });
  });
  router.post('/:paymentId/refunds/reconcile', async (req, res) => {
    const paymentId = parse(uuid, req.params.paymentId);
    const [attempts] = await pool.execute(
      "SELECT id,order_id,provider_order_id,currency FROM cashfree_payment_attempts WHERE id=? AND payment_environment<>'sandbox'",
      [paymentId],
    );
    if (!attempts.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
    if (!config.cashfreeConfigured)
      return ok(res, { synced: false, refunds: [] });

    const attempt = attempts[0];
    const response = await provider.listRefunds(attempt.provider_order_id);
    const gatewayRefunds = Array.isArray(response)
      ? response
      : Array.isArray(response?.data)
        ? response.data
        : [];
    const refunds = [];
    for (const gatewayRefund of gatewayRefunds) {
      const merchantRefundId = String(gatewayRefund?.refund_id || '').trim();
      const cashfreeRefundId = String(gatewayRefund?.cf_refund_id || '').trim();
      const reference = String(merchantRefundId || cashfreeRefundId).slice(0, 100);
      const amount = gatewayRefund?.refund_amount;
      if (!reference || amount == null || amountCents(amount) <= 0n) continue;

      let [matches] = await pool.execute(
        "SELECT id,order_id FROM cashfree_payment_transactions WHERE attempt_id=? AND kind='Refund' AND provider_reference IN (?,?) LIMIT 1",
        [attempt.id, merchantRefundId.slice(0, 100), cashfreeRefundId.slice(0, 100)],
      );
      if (!matches.length) {
        await pool.execute(
          "INSERT INTO cashfree_payment_transactions(id,attempt_id,order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Refund','Pending',?,?,NULL,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE provider_reference=VALUES(provider_reference)",
          [randomUUID(), attempt.id, attempt.order_id, reference, decimalAmount(amountCents(amount)), gatewayRefund.refund_currency || attempt.currency],
        );
        [matches] = await pool.execute(
          "SELECT id,order_id FROM cashfree_payment_transactions WHERE attempt_id=? AND kind='Refund' AND provider_reference=? LIMIT 1",
          [attempt.id, reference],
        );
      }
      if (!matches.length) continue;
      const synced = await syncOrderRefundState(pool, {
        refundId: matches[0].id,
        orderId: matches[0].order_id,
        fallbackRef: reference,
        gatewayResponse: gatewayRefund,
      });
      refunds.push({
        id: matches[0].id,
        amount: decimalAmount(amountCents(amount)),
        status: synced.nextStatus,
      });
    }
    return ok(res, { synced: true, refunds });
  });
  router.get("/:paymentId", async (req, res) => {
    const id = parse(uuid, req.params.paymentId);
    const [rows] = await pool.execute(
      "SELECT a.*,o.order_number,o.public_order_number,u.name customer_name,u.email customer_email FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id JOIN users u ON u.id=o.user_id WHERE a.id=? AND a.payment_environment<>'sandbox'",
      [id],
    );
    if (!rows.length) fail(404, "PAYMENT_NOT_FOUND", "Payment not found.");
    const [transactions] = await pool.execute(
      "SELECT kind,status,amount,currency,provider_reference paymentReference,payment_method paymentMethod,transaction_at transactionAt FROM cashfree_payment_transactions WHERE attempt_id=? ORDER BY transaction_at,id",
      [id],
    );
    return ok(res, {
      ...rows[0],
      orderNumber: publicOrderNumber(
        rows[0].public_order_number,
        rows[0].order_number,
      ),
      transactions: transactions.map((row) => ({
        ...row,
        amount: String(row.amount),
      })),
    });
  });
  router.post("/:paymentId/recheck", async (req, res) => {
    const id = parse(uuid, req.params.paymentId);
    const [rows] = await pool.execute(
      "SELECT a.order_id,a.id attempt_id,o.user_id FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.id=? AND a.payment_environment<>'sandbox'",
      [id],
    );
    if (!rows.length) fail(404, "PAYMENT_NOT_FOUND", "Payment not found.");
    return ok(
      res,
      await verifyAttempt(
        pool,
        config,
        provider,
        rows[0].order_id,
        rows[0].user_id,
        rows[0].attempt_id,
      ),
    );
  });
  router.post("/reconcile", async (req, res) => {
    const { limit } = parse(
      z
        .object({ limit: z.coerce.number().int().min(1).max(25).default(10) })
        .strict(),
      req.body || {},
    );
    const [candidates] = await pool.execute(
      "SELECT a.id,a.order_id,o.user_id FROM cashfree_payment_attempts a JOIN account_orders o ON o.id=a.order_id WHERE a.status IN ('Creating','Pending','Unknown') OR a.reconciliation_status='Review' ORDER BY a.updated_at ASC LIMIT ?",
      [limit],
    );
    const results = [];
    for (const candidate of candidates) {
      try {
        results.push({
          paymentId: candidate.id,
          ...(await verifyAttempt(
            pool,
            config,
            provider,
            candidate.order_id,
            candidate.user_id,
            candidate.id,
          )),
        });
      } catch (error) {
        results.push({
          paymentId: candidate.id,
          status: "error",
          errorCode: error.code || "RECONCILIATION_FAILED",
        });
      }
    }
    return ok(res, { checked: results.length, results });
  });
  const refundBodySchema = z.object({
    amount: z.preprocess(
      (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : value),
      z.string().trim().regex(/^(0|[1-9]\d{0,11})(?:\.\d{1,2})?$/).refine((value) => amountCents(value) > 0n, 'Refund amount must be positive.'),
    ),
    reason: z.string().trim().max(250).optional(),
  }).strict();

  router.post('/:paymentId/refund', async (req, res) => {
    if (config.CASHFREE_REFUNDS_ENABLED !== 'true') {
      fail(403, 'REFUNDS_DISABLED', 'Refund execution is disabled pending merchant operational approval.');
    }
    if (!config.cashfreeConfigured) {
      fail(503, 'REFUND_UNAVAILABLE', 'Online payment provider is not configured.');
    }
    const paymentId = parse(uuid, req.params.paymentId);
    const body = parse(refundBodySchema, req.body);
    const requestedCents = amountCents(body.amount);
    const requestedAmount = decimalAmount(requestedCents);

    const reserved = await transaction(pool, async (db) => {
      const [attemptRows] = await db.execute(
        `SELECT a.id,a.order_id,a.provider_order_id,a.payment_environment,a.status,a.currency,o.status order_status,o.payment_status order_payment_status
         FROM cashfree_payment_attempts a
         JOIN account_orders o ON o.id=a.order_id
         WHERE a.id=? AND a.payment_environment<>'sandbox'
         FOR UPDATE`,
        [paymentId],
      );
      if (!attemptRows.length) fail(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
      const attempt = attemptRows[0];
      if (attempt.payment_environment !== config.CASHFREE_ENV) {
        fail(409, 'PAYMENT_ENVIRONMENT_NOT_ACTIVE', 'This payment belongs to a different Cashfree environment and cannot be refunded with the currently active credentials.');
      }
      if (attempt.status !== 'Paid') {
        fail(409, 'PAYMENT_NOT_PAID', 'Only captured paid payments can be refunded.');
      }
      if (attempt.currency !== 'INR') {
        fail(422, 'UNSUPPORTED_CURRENCY', 'Cashfree refunds are currently supported for INR orders only.');
      }
      const [[balance]] = await db.execute(
        `SELECT
           COALESCE(SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END),0) paid,
           COALESCE(SUM(CASE WHEN kind='Refund' AND status IN ('Pending','Completed') THEN amount ELSE 0 END),0) refunded
         FROM cashfree_payment_transactions
         WHERE attempt_id=?`,
        [paymentId],
      );
      const [[manualRefunds]] = await db.execute(
        `SELECT
           COALESCE(SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END),0) paid,
           COALESCE(SUM(CASE WHEN kind='Refund' AND status IN ('Pending','Completed') THEN amount ELSE 0 END),0) refunded
         FROM order_financial_records
         WHERE order_id=?`,
        [attempt.order_id],
      );
      const gatewayRemaining = amountCents(balance.paid) - amountCents(balance.refunded);
      const orderRemaining =
        amountCents(balance.paid) +
        amountCents(manualRefunds.paid) -
        (amountCents(balance.refunded) + amountCents(manualRefunds.refunded));
      const remaining = gatewayRemaining < orderRemaining ? gatewayRemaining : orderRemaining;
      if (remaining <= 0n || requestedCents > remaining) {
        fail(409, 'REFUND_EXCEEDS_COLLECTED', 'The refund amount exceeds the verified refundable balance remaining.');
      }
      const refundId = randomUUID();
      const merchantRefundId = `rfnd_${randomUUID().replaceAll('-', '')}`;
      const idempotencyKey = randomUUID();
      await db.execute(
        "INSERT INTO cashfree_payment_transactions(id,attempt_id,order_id,provider_reference,kind,status,amount,currency,payment_method,transaction_at) VALUES(?,?,?,?,'Refund','Pending',?,?,NULL,UTC_TIMESTAMP())",
        [refundId, paymentId, attempt.order_id, merchantRefundId, requestedAmount, attempt.currency],
      );
      return {
        refundId,
        merchantRefundId,
        idempotencyKey,
        attemptId: paymentId,
        orderId: attempt.order_id,
        providerOrderId: attempt.provider_order_id,
        currency: attempt.currency,
      };
    });

    let gatewayResponse;
    try {
      gatewayResponse = await provider.createRefund(
        reserved.providerOrderId,
        {
          refund_id: reserved.merchantRefundId,
          refund_amount: Number(requestedCents) / 100,
          ...(body.reason ? { refund_note: body.reason } : {}),
        },
        reserved.idempotencyKey,
      );
    } catch (error) {
      if (error.status === 503) {
        await pool.execute("UPDATE cashfree_payment_attempts SET reconciliation_status='Review' WHERE id=?", [reserved.attemptId]).catch(() => {});
      } else {
        await pool.execute("UPDATE cashfree_payment_transactions SET status='Failed' WHERE id=? AND status='Pending'", [reserved.refundId]).catch(() => {});
      }
      if (error instanceof CashfreeError) {
        const providerCode = safeReason(error.providerCode || 'CASHFREE_REQUEST_FAILED');
        console.error(JSON.stringify({ level: 'error', event: 'cashfree_refund_failed', providerCode, status: error.status }));
        if (error.providerCode === 'ip_not_whitelisted') {
          fail(502, 'CASHFREE_IP_NOT_WHITELISTED', 'Cashfree blocked this refund because the server public IPv4 address is not whitelisted in Cashfree Payment Gateway > Developers > IP Whitelisting.');
        }
        if (error.status === 502) {
          fail(502, 'CASHFREE_REFUND_REJECTED', `Cashfree rejected the refund request (${providerCode}).`);
        }
        fail(503, 'CASHFREE_REFUND_UNAVAILABLE', 'Cashfree could not confirm the refund right now. Check status before retrying.');
      }
      throw error;
    }

    const { rawStatus, nextStatus, providerReference } = await syncOrderRefundState(pool, {
      refundId: reserved.refundId,
      orderId: reserved.orderId,
      fallbackRef: reserved.merchantRefundId,
      gatewayResponse,
    });

    return ok(
      res,
      {
        refundId: reserved.refundId,
        merchantRefundId: reserved.merchantRefundId,
        providerReference,
        status: nextStatus,
        providerStatus: rawStatus || null,
        amount: requestedAmount,
        currency: reserved.currency,
        orderId: reserved.orderId,
        paymentId: reserved.attemptId,
      },
      201,
    );
  });
  return router;
}
