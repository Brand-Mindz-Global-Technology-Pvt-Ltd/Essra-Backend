import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "../db.js";
import { fail, ok, parse } from "../http.js";
import { digest, safeEqual } from "../security.js";
import { isAllowedAdminEmail } from "../adminAccess.js";
import { sessionCookieName } from "../sessionCookies.js";
import { orderChannelDetails, orderChannelFor } from "../orderChannel.js";
import { publicOrderNumber } from "../orderNumber.js";

const input = z.object({
  customerId: z.string().uuid(),
  orderType: z.enum(["ORDER", "RETURN", "REPLACE", "CREDIT", "DEBIT"]),
  salesOrg: z.string().trim().regex(/^[A-Z0-9_-]{2,20}$/).default("CHEN"),
  items: z.array(z.object({ productId: z.string().trim().min(1).max(100), quantity: z.number().int().min(1).max(99) }).strict()).min(1).max(100),
  paymentStatus: z.enum(["Paid", "Unpaid"]),
  paymentMethod: z.enum(["Cash", "UPI", "Bank transfer", "Other"]).nullable(),
  paymentReference: z.string().trim().max(100).default(""),
}).strict();

async function lockAdmin(db, req, config) {
  const token = req.cookies?.[sessionCookieName(config, req, true)];
  if (!token) fail(401, "ADMIN_UNAUTHENTICATED", "Please sign in again.");
  const [rows] = await db.execute(
    "SELECT a.email,s.csrf_token FROM admin a JOIN admin_sessions s ON s.admin_id=a.id WHERE a.id=? AND s.token_hash=? AND a.active=TRUE AND s.expires_at>UTC_TIMESTAMP() FOR UPDATE",
    [req.admin.id, digest(token)],
  );
  if (!rows[0] || !isAllowedAdminEmail(rows[0].email))
    fail(401, "ADMIN_UNAUTHENTICATED", "Your admin session has expired.");
  if (!safeEqual(req.get("X-CSRF-Token"), rows[0].csrf_token))
    fail(403, "CSRF_INVALID", "A valid admin CSRF token is required.");
}

export function offlineOrderRouter(pool, config) {
  const router = Router();
  router.post("/", async (req, res) => {
    const data = parse(input, req.body);
    if (data.paymentStatus === "Paid" && !data.paymentMethod)
      fail(422, "PAYMENT_METHOD_REQUIRED", "Choose how the customer paid.");
    if (data.paymentStatus === "Unpaid" && data.paymentMethod)
      fail(422, "INVALID_PAYMENT_METHOD", "An unpaid order cannot have a payment method.");
    if (new Set(data.items.map((item) => item.productId)).size !== data.items.length)
      fail(422, "DUPLICATE_ITEMS", "Each product can appear only once. Update its quantity instead.");

    const result = await transaction(pool, async (db) => {
      await lockAdmin(db, req, config);
      const [customers] = await db.execute(
        "SELECT id,name,active,customer_group,customer_type FROM users WHERE id=? FOR UPDATE",
        [data.customerId],
      );
      if (!customers[0]) fail(404, "CUSTOMER_NOT_FOUND", "Choose an existing customer.");
      if (!customers[0].active) fail(409, "CUSTOMER_INACTIVE", "This customer account is inactive.");

      const ids = data.items.map((item) => item.productId);
      const [products] = await db.execute(
        `SELECT p.id,p.name,p.price,p.active,p.in_stock,c.active category_active FROM products p LEFT JOIN category c ON c.id=p.category_id WHERE p.id IN (${ids.map(() => "?").join(",")}) ORDER BY p.id FOR UPDATE`,
        ids,
      );
      const lines = data.items.map(({ productId, quantity }) => {
        const product = products.find((item) => item.id === productId);
        if (!product || !product.active || !product.in_stock || product.category_active === 0)
          fail(409, "PRODUCT_UNAVAILABLE", "A selected product is inactive or unavailable. Refresh products and try again.");
        const cents = Math.round(Number(product.price) * 100);
        if (!Number.isSafeInteger(cents) || cents < 0)
          fail(409, "INVALID_PRODUCT_PRICE", "A selected product has an invalid price.");
        return { productId, name: product.name, quantity, unitPrice: cents / 100, lineTotal: (cents * quantity) / 100 };
      });
      const totalCents = lines.reduce((sum, item) => sum + Math.round(item.lineTotal * 100), 0);
      if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents > 10000000000)
        fail(422, "ORDER_LIMIT", "The order total is outside the supported range.");
      const id = randomUUID();
      const orderNumber = `OFFLINE-${id}`;
      const paymentStatus = data.paymentStatus === "Paid" ? "paid" : "unpaid";
      const paymentMethod = data.paymentStatus === "Paid" ? data.paymentMethod.toLowerCase().replaceAll(" ", "_") : null;
      const [addresses] = await db.execute(
        "SELECT address_type,recipient,phone,line1,line2,landmark,city,region,postal_code,country FROM user_addresses WHERE user_id=? AND address_type='Shipping' ORDER BY is_default DESC,created_at,id LIMIT 1",
        [data.customerId],
      );
      const shippingAddress = addresses[0] ? {
        ...addresses[0], name: customers[0].name, postalCode: addresses[0].postal_code,
      } : null;
      await db.execute(
        "INSERT INTO account_orders(id,user_id,order_number,status,fulfillment_status,currency,total,subtotal,payment_status,payment_method,payment_environment,shipping_address,billing_address,items,order_channel,order_type,sales_org,customer_group,customer_type) VALUES(?,?,?,'confirmed','confirmed','INR',?,?,?, ?,NULL,?,NULL,?,?,?, ?,?,?)",
        [id, data.customerId, orderNumber, totalCents / 100, totalCents / 100, paymentStatus, paymentMethod, shippingAddress ? JSON.stringify(shippingAddress) : null, JSON.stringify(lines), orderChannelFor("admin-order"), data.orderType, data.salesOrg, customers[0].customer_group, customers[0].customer_type],
      );
      await db.execute(
        "INSERT INTO account_order_fulfillment_events(id,order_id,previous_status,fulfillment_status,changed_by,note) VALUES(?,?,NULL,'confirmed',?,'Manual order created by admin')",
        [randomUUID(), id, req.admin.id],
      );
      for (const item of lines)
        await db.execute(
          "INSERT INTO account_order_items(id,order_id,product_id,product_name,quantity,unit_price) VALUES(?,?,?,?,?,?)",
          [randomUUID(), id, item.productId, item.name, item.quantity, item.unitPrice],
        );
      await db.execute(
        "INSERT INTO order_financial_reconciliations(order_id,history_complete,source,evidence_reference,verified_by) VALUES(?,TRUE,'AdminOfflineOrder',?,?)",
        [id, `offline-order:${id}`, req.admin.id],
      );
      if (data.paymentStatus === "Paid") {
        const reference = `OFFLINE-${id}`;
        const evidence = data.paymentReference || `admin-recorded:${id}`;
        const transactionAt = new Date();
        const financialId = randomUUID();
        const financialData = { reference, kind: "Payment", status: "Completed", amount: (totalCents / 100).toFixed(2), currency: "INR", transactionAt: transactionAt.toISOString(), evidenceReference: evidence };
        await db.execute(
          "INSERT INTO order_financial_records(id,order_id,reference,source,kind,status,amount,currency,transaction_at,evidence_reference,created_by,updated_by) VALUES(?,?,?,'AdminVerified','Payment','Completed',?,'INR',?,?,?,?)",
          [financialId, id, reference, financialData.amount, transactionAt, evidence, req.admin.id, req.admin.id],
        );
        await db.execute(
          "INSERT INTO order_financial_audit(id,order_id,record_id,actor_id,action,previous_data,recorded_data) VALUES(?,?,?,?,'RecordCreated',NULL,?)",
          [randomUUID(), id, financialId, req.admin.id, JSON.stringify(financialData)],
        );
      }
      const [[saved]] = await db.execute("SELECT public_order_number FROM account_orders WHERE id=?", [id]);
      return { id, number: publicOrderNumber(saved.public_order_number, orderNumber), total: totalCents / 100, currency: "INR", status: "confirmed", paymentStatus, paymentMethod, orderType: data.orderType, salesOrg: data.salesOrg, customerGroup: customers[0].customer_group || "", ...orderChannelDetails(orderChannelFor("admin-order")) };
    });
    return ok(res, result, 201);
  });
  return router;
}
