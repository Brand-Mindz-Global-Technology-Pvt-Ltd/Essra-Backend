import { orderChannelDetails } from '../orderChannel.js';
import { publicOrderNumber } from '../orderNumber.js';
import { Router } from "express";
import { z } from "zod";
import { parse, ok, fail } from "../http.js";
import {
  customerPurchases,
  purchaseLimitations,
} from "../customerPurchases.js";
import { adminOrderDetails } from "../adminOrderDetails.js";

const idSchema = z.string().uuid();
async function requireCustomer(pool, id) {
  const [rows] = await pool.execute("SELECT id FROM users WHERE id=?", [id]);
  if (!rows.length) fail(404, "NOT_FOUND", "Customer not found.");
}
export function customerProfileRouter(pool) {
  const router = Router(); // Parent customerRouter is behind existing admin authorization.
  router.get("/:id/summary", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    await requireCustomer(pool, id);
    const totals = (await customerPurchases(pool, [id])).get(id);
    return ok(res, {
      customerId: id,
      ...totals,
      orderChannelAvailable: true,
      refundInformationAvailable: totals.financialInformationAvailable,
      limitations: [
        ...purchaseLimitations,
        "Historical orders without reliable creation evidence remain Unverified. Payment method and customer registration source do not determine an order channel.",
        "Order counts include unpaid and cancelled records and exclude legacy test orders. Last Purchase Date is the latest recorded paid, non-cancelled purchase.",
      ],
    });
  });
  router.get("/:id/orders", async (req, res) => {
    const id = parse(idSchema, req.params.id);
    const { page, pageSize } = parse(
      z
        .object({
          page: z.coerce.number().int().min(1).max(100000).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
        })
        .strict(),
      req.query,
    );
    await requireCustomer(pool, id);
    const [[count]] = await pool.execute(
      "SELECT COUNT(*) total FROM account_orders WHERE user_id=? AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid'",
      [id],
    );
    const [rows] = await pool.execute(
      `SELECT id,order_channel,order_number,public_order_number,status,fulfillment_status,currency,total,payment_status,payment_method,payment_environment,items,tracking_number,shipping_provider,shipped_at,delivered_at,created_at FROM account_orders WHERE user_id=? AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid' ORDER BY created_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      [id],
    );
    const [items] = rows.length
      ? await pool.execute(
          `SELECT id,order_id,product_id,product_name,quantity,unit_price,line_total FROM account_order_items WHERE order_id IN (${rows.map(() => "?").join(",")}) ORDER BY id`,
          rows.map((row) => row.id),
        )
      : [[]];
    return ok(res, {
      customerId: id,
      items: rows.map((row) => {
        const lineItems = items.filter((item) => item.order_id === row.id),
          legacy =
            typeof row.items === "string" ? JSON.parse(row.items) : row.items;
        return {
          id: row.id,
          number: publicOrderNumber(row.public_order_number, row.order_number),
          createdAt: row.created_at,
          ...orderChannelDetails(row.order_channel),
          channelAvailable: true,
          total: String(row.total),
          currency: row.currency,
          paymentStatus: row.payment_status,
          paymentMethod: row.payment_method,
          paymentEnvironment: row.payment_environment,
          testPayment: row.payment_environment === 'sandbox',
          status: row.status,
          fulfillmentStatus: row.fulfillment_status,
          invoiceNumber: ['sandbox','unknown'].includes(row.payment_environment) ? null : `INV-${row.order_number}`,
          invoiceAvailable: !['sandbox','unknown'].includes(row.payment_environment),
          trackingNumber: row.tracking_number,
          shippingProvider: row.shipping_provider,
          shippedAt: row.shipped_at,
          deliveredAt: row.delivered_at,
          items: lineItems.length
            ? lineItems.map((item) => ({
                id: item.id,
                productId: item.product_id,
                name: item.product_name,
                quantity: item.quantity,
                unitPrice: String(item.unit_price),
                lineTotal: String(item.line_total),
              }))
            : Array.isArray(legacy)
              ? legacy
              : [],
        };
      }),
      total: Number(count.total),
      page,
      pageSize,
      orderChannelAvailable: true,
    });
  });
  router.get("/:id/orders/:orderId", async (req, res) => {
    const id = parse(idSchema, req.params.id),
      orderId = parse(idSchema, req.params.orderId);
    await requireCustomer(pool, id);
    return ok(res, await adminOrderDetails(pool, orderId, id));
  });
  return router;
}
