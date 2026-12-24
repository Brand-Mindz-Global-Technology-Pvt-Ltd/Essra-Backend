import { digest, safeEqual } from "../security.js";
import { isAllowedAdminEmail } from "../adminAccess.js";
import { sessionCookieName } from "../sessionCookies.js";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, ok, fail, text } from "../http.js";
import { transaction } from "../db.js";
import {
  minorUnits,
  decimalAmount,
  financialTotals,
} from "../financialAmounts.js";
const idSchema = z.string().uuid();
const when = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) => Date.parse(value) <= Date.now() + 60000,
    "Transaction date cannot be in the future.",
  );
const evidence = text(250);
const input = z
  .object({
    reference: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.:/-]{1,100}$/),
    kind: z.enum(["Payment", "Refund"]),
    status: z.enum(["Pending", "Completed", "Failed"]),
    amount: z
      .string()
      .trim()
      .regex(/^(0|[1-9]\d{0,11})(?:\.\d{1,2})?$/)
      .refine(
        (value) =>
          /^(0|[1-9]\d{0,11})(?:\.\d{1,2})?$/.test(value) &&
          minorUnits(value) > 0n,
        "Amount must be positive.",
      ),
    currency: z.string().regex(/^[A-Z]{3}$/),
    transactionAt: when,
    evidenceReference: evidence,
  })
  .strict();
const date = (value) => {
  const d = new Date(value);
  d.setUTCMilliseconds(0);
  return d.toISOString();
};
const dto = (row) => ({
  id: row.id,
  orderId: row.order_id,
  reference: row.reference,
  source: row.source,
  kind: row.kind,
  status: row.status,
  amount: String(row.amount),
  currency: row.currency,
  transactionAt: date(row.transaction_at),
  evidenceReference: row.evidence_reference,
  createdBy: row.creator_name || row.created_by,
  updatedBy: row.editor_name || row.updated_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
async function lockFinancialAdmin(db, req, config) {
  const token = req.cookies?.[sessionCookieName(config, req, true)];
  if (!token) fail(401, "ADMIN_UNAUTHENTICATED", "Please sign in again.");
  const [rows] = await db.execute(
    "SELECT a.id,a.email,s.csrf_token FROM admin a JOIN admin_sessions s ON s.admin_id=a.id WHERE a.id=? AND s.token_hash=? AND a.active=TRUE AND s.expires_at>UTC_TIMESTAMP() FOR UPDATE",
    [req.admin.id, digest(token)],
  );
  if (!rows[0] || !isAllowedAdminEmail(rows[0].email))
    fail(401, "ADMIN_UNAUTHENTICATED", "Your admin session has expired.");
  if (!safeEqual(req.get("X-CSRF-Token"), rows[0].csrf_token))
    fail(403, "CSRF_INVALID", "A valid admin CSRF token is required.");
}
async function lockOrder(db, id) {
  const [rows] = await db.execute(
    "SELECT id,user_id,total,currency,status FROM account_orders WHERE id=? FOR UPDATE",
    [id],
  );
  if (!rows.length) fail(404, "NOT_FOUND", "Order not found.");
  if (rows[0].status.toLowerCase() === "test")
    fail(
      409,
      "TEST_ORDER",
      "Legacy test orders cannot receive financial records.",
    );
  return rows[0];
}
async function validateBudget(db, order, record, excludeId = "") {
  if (order.currency !== record.currency)
    fail(422, "CURRENCY_MISMATCH", "Use the order currency.");
  // Refund ceilings must include both admin-verified history and captured
  // production Cashfree transactions. Include pending refunds as reserved
  // amounts so two admins cannot independently over-refund the same balance.
  const [[totals]] = await db.execute(
    `SELECT
      COALESCE(SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END),0) paid,
      COALESCE(SUM(CASE WHEN kind='Refund' AND status IN ('Pending','Completed') THEN amount ELSE 0 END),0) refunded
     FROM (
       SELECT kind,status,amount FROM order_financial_records WHERE order_id=? AND id<>?
       UNION ALL
       SELECT t.kind,t.status,t.amount
       FROM cashfree_payment_transactions t
       JOIN cashfree_payment_attempts a ON a.id=t.attempt_id
       WHERE t.order_id=? AND a.payment_environment='production'
     ) verified_history`,
    [order.id, excludeId, order.id],
  );
  const paid = minorUnits(totals.paid),
    refunded = minorUnits(totals.refunded),
    amount = minorUnits(record.amount);
  if (
    record.kind === "Refund" &&
    record.status !== "Failed" &&
    amount > paid - refunded
  )
    fail(
      409,
      "REFUND_EXCEEDS_COLLECTED",
      "The refund exceeds the verified collected amount remaining.",
    );
}
async function audit(db, orderId, recordId, actor, action, before, after) {
  await db.execute(
    "INSERT INTO order_financial_audit(id,order_id,record_id,actor_id,action,previous_data,recorded_data) VALUES(?,?,?,?,?,?,?)",
    [
      randomUUID(),
      orderId,
      recordId,
      actor,
      action,
      before ? JSON.stringify(before) : null,
      JSON.stringify(after),
    ],
  );
}
async function saved(db, id) {
  const [rows] = await db.execute(
    "SELECT * FROM order_financial_records WHERE id=?",
    [id],
  );
  return dto(rows[0]);
}
function conflict(error) {
  if (error.code === "ER_DUP_ENTRY")
    fail(
      409,
      "FINANCIAL_REFERENCE_CONFLICT",
      "This transaction reference is already recorded.",
    );
  throw error;
}
// Mounted only after existing admin authorization and CSRF middleware. No gateway calls.
export function orderFinancialRouter(pool, config) {
  const router = Router();
  router.get("/:id/financial-records", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const [orders] = await pool.execute(
      "SELECT id FROM account_orders WHERE id=?",
      [id],
    );
    if (!orders.length) fail(404, "NOT_FOUND", "Order not found.");
    const [records] = await pool.execute(
      "SELECT f.*,a.name creator_name,b.name editor_name FROM order_financial_records f LEFT JOIN admin a ON a.id=f.created_by LEFT JOIN admin b ON b.id=f.updated_by WHERE f.order_id=? ORDER BY f.created_at,f.id",
      [id],
    );
    const [coverage] = await pool.execute(
      "SELECT c.*,a.name verifier_name FROM order_financial_reconciliations c LEFT JOIN admin a ON a.id=c.verified_by WHERE c.order_id=?",
      [id],
    );
    return ok(res, {
      records: records.map(dto),
      totals: (await financialTotals(pool, { orderId: id }))[0] || null,
      reconciliation: coverage[0]
        ? {
            complete: Boolean(coverage[0].history_complete),
            source: coverage[0].source,
            evidenceReference: coverage[0].evidence_reference,
            verifiedBy: coverage[0].verifier_name || null,
            updatedAt: coverage[0].updated_at,
          }
        : null,
    });
  });
  router.post("/:id/financial-records", async (req, res) => {
    const orderId = parse(idSchema, req.params.id),
      data = parse(input, req.body);
    data.amount = decimalAmount(minorUnits(data.amount));
    data.transactionAt = date(data.transactionAt);
    try {
      const result = await transaction(pool, async (db) => {
        await lockFinancialAdmin(db, req, config);
        const order = await lockOrder(db, orderId);
        if (order.currency !== data.currency)
          fail(422, "CURRENCY_MISMATCH", "Use the order currency.");
        const [existing] = await db.execute(
          "SELECT * FROM order_financial_records WHERE source='AdminVerified' AND reference=? FOR UPDATE",
          [data.reference],
        );
        if (existing.length) {
          const old = existing[0];
          if (
            old.order_id !== orderId ||
            old.kind !== data.kind ||
            old.status !== data.status ||
            String(old.amount) !== data.amount ||
            old.currency !== data.currency ||
            date(old.transaction_at) !== date(data.transactionAt) ||
            old.evidence_reference !== data.evidenceReference
          )
            fail(
              409,
              "FINANCIAL_REFERENCE_CONFLICT",
              "This reference has different recorded details.",
            );
          return { record: dto(old), created: false };
        }
        await validateBudget(db, order, data);
        const id = randomUUID();
        await db.execute(
          "INSERT INTO order_financial_records(id,order_id,reference,source,kind,status,amount,currency,transaction_at,evidence_reference,created_by,updated_by) VALUES(?,?,?,'AdminVerified',?,?,?,?,?,?,?,?)",
          [
            id,
            orderId,
            data.reference,
            data.kind,
            data.status,
            data.amount,
            data.currency,
            new Date(data.transactionAt),
            data.evidenceReference,
            req.admin.id,
            req.admin.id,
          ],
        );
        await audit(db, orderId, id, req.admin.id, "RecordCreated", null, data);
        return { record: await saved(db, id), created: true };
      });
      return ok(res, result.record, result.created ? 201 : 200);
    } catch (error) {
      conflict(error);
    }
  });
  router.patch("/:id/financial-records/:recordId", async (req, res) => {
    const orderId = parse(idSchema, req.params.id),
      id = parse(idSchema, req.params.recordId);
    const data = parse(
      z
        .object({
          status: z.enum(["Completed", "Failed"]),
          transactionAt: when,
          evidenceReference: evidence,
        })
        .strict(),
      req.body,
    );
    data.transactionAt = date(data.transactionAt);
    const record = await transaction(pool, async (db) => {
      await lockFinancialAdmin(db, req, config);
      const order = await lockOrder(db, orderId);
      const [rows] = await db.execute(
        "SELECT * FROM order_financial_records WHERE id=? AND order_id=? FOR UPDATE",
        [id, orderId],
      );
      if (!rows.length) fail(404, "NOT_FOUND", "Financial record not found.");
      const old = rows[0];
      if (old.status !== "Pending") {
        if (
          old.status === data.status &&
          date(old.transaction_at) === date(data.transactionAt) &&
          old.evidence_reference === data.evidenceReference
        )
          return dto(old);
        fail(
          409,
          "FINANCIAL_RECORD_FINAL",
          "Completed and failed records cannot be edited.",
        );
      }
      await validateBudget(db, order, { ...old, status: data.status }, id);
      await db.execute(
        "UPDATE order_financial_records SET status=?,transaction_at=?,evidence_reference=?,updated_by=? WHERE id=?",
        [
          data.status,
          new Date(data.transactionAt),
          data.evidenceReference,
          req.admin.id,
          id,
        ],
      );
      await audit(
        db,
        orderId,
        id,
        req.admin.id,
        "StatusChanged",
        dto(old),
        data,
      );
      return saved(db, id);
    });
    return ok(res, record);
  });
  router.put("/:id/financial-reconciliation", async (req, res) => {
    const orderId = parse(idSchema, req.params.id),
      data = parse(
        z
          .object({ complete: z.boolean(), evidenceReference: evidence })
          .strict(),
        req.body,
      );
    await transaction(pool, async (db) => {
      await lockFinancialAdmin(db, req, config);
      await lockOrder(db, orderId);
      const [before] = await db.execute(
        "SELECT * FROM order_financial_reconciliations WHERE order_id=? FOR UPDATE",
        [orderId],
      );
      if (
        before[0] &&
        Boolean(before[0].history_complete) === data.complete &&
        before[0].evidence_reference === data.evidenceReference &&
        before[0].verified_by === req.admin.id
      )
        return;
      await db.execute(
        "INSERT INTO order_financial_reconciliations(order_id,history_complete,source,evidence_reference,verified_by) VALUES(?,?,'AdminVerified',?,?) ON DUPLICATE KEY UPDATE history_complete=VALUES(history_complete),source=VALUES(source),evidence_reference=VALUES(evidence_reference),verified_by=VALUES(verified_by),updated_at=CURRENT_TIMESTAMP",
        [orderId, data.complete, data.evidenceReference, req.admin.id],
      );
      await audit(
        db,
        orderId,
        null,
        req.admin.id,
        "Reconciled",
        before[0],
        data,
      );
    });
    return ok(res, { orderId, complete: data.complete });
  });
  return router;
}
