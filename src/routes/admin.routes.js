import { Router } from "express";
import { z } from "zod";
import { parse, ok, fail } from "../http.js";
import { categoryRouter } from "./category.routes.js";
import { productRouter } from './product.routes.js';

const paging = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  status: z.enum(["", "Active", "Inactive"]).default(""),
});

export function adminRouter(pool, config, authenticate) {
  const router = Router();
  router.use(authenticate);
  router.use("/categories", categoryRouter(pool));
  router.use('/products',productRouter(pool));
  router.get("/orders/:id", async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const [rows] = await pool.execute(
      "SELECT o.id,o.order_number,o.status,o.currency,o.total,o.subtotal,o.shipping_amount,o.tax_amount,o.discount_amount,o.payment_status,o.payment_method,o.shipping_address,o.items,o.tracking_number,o.shipped_at,o.delivered_at,o.updated_at,o.created_at,u.name customer,u.email,u.phone FROM account_orders o JOIN users u ON u.id=o.user_id WHERE o.id=?",
      [id],
    );
    if (!rows.length) fail(404, "NOT_FOUND", "Order not found.");
    const row = rows[0];
    const [items] = await pool.execute("SELECT i.id,i.product_id,i.sku,i.product_name,i.quantity,i.unit_price,i.line_total,p.image,p.weight FROM account_order_items i LEFT JOIN products p ON p.id=i.product_id WHERE i.order_id=? ORDER BY i.id", [id]);
    const legacyItems = typeof row.items === 'string' ? JSON.parse(row.items) : row.items;
    return ok(res, {
      id: row.id, number: row.order_number, invoiceNumber: `INV-${row.order_number}`,
      customer: row.customer, email: row.email, status: row.status, currency: row.currency,
      total: Number(row.total), subtotal: row.subtotal == null ? null : Number(row.subtotal),
      shipping: row.shipping_amount == null ? null : Number(row.shipping_amount),
      tax: row.tax_amount == null ? null : Number(row.tax_amount),
      discount: row.discount_amount == null ? null : Number(row.discount_amount),
      paymentStatus: row.payment_status, paymentMethod: row.payment_method,
      shippingAddress: typeof row.shipping_address === 'string' ? JSON.parse(row.shipping_address) : row.shipping_address,
      phone: row.phone, createdAt: row.created_at, updatedAt: row.updated_at,
      trackingNumber: row.tracking_number, shippedAt: row.shipped_at, deliveredAt: row.delivered_at,
      items: items.length ? items.map(item => ({ id: item.id, productId: item.product_id, sku: item.sku, name: item.product_name, image:item.image,weight:item.weight,quantity: item.quantity, unitPrice: Number(item.unit_price), lineTotal: Number(item.line_total) })) : Array.isArray(legacyItems) ? legacyItems : [],
    });
  });
  router.get("/orders", async (req, res) => {
    const { page, pageSize, search, status } = parse(
      paging.extend({ status: z.string().trim().max(30).default("") }),
      req.query,
    );
    const conditions = [], params = [];
    if (search) {
      conditions.push("(LOCATE(?,o.order_number)>0 OR LOCATE(?,u.name)>0 OR LOCATE(?,u.email)>0)");
      params.push(search, search, search);
    }
    if (status) {
      conditions.push("o.status=?");
      params.push(status);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const source = "FROM account_orders o JOIN users u ON u.id=o.user_id";
    const [[count]] = await pool.execute(`SELECT COUNT(*) total ${source}${where}`, params);
    const [rows] = await pool.execute(
      `SELECT o.id,o.order_number,o.total,o.currency,o.created_at,o.status,u.name customer ${source}${where} ORDER BY o.created_at DESC,o.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    const [statuses] = await pool.execute("SELECT DISTINCT status FROM account_orders ORDER BY status");
    return ok(res, {
      items: rows.map(row => ({
        id: row.id,
        number: row.order_number,
        customer: row.customer,
        total: Number(row.total),
        currency: row.currency,
        createdAt: row.created_at,
        status: row.status,
      })),
      total: Number(count.total), page, pageSize,
      statuses: statuses.map(row => row.status),
      capabilities: { create: false, update: false, delete: false },
    });
  });
  router.get("/customers", async (req, res) => {
    const { page, pageSize, search, status } = parse(paging, req.query);
    const conditions = [],
      params = [];
    if (search) {
      conditions.push(
        "(LOCATE(?,name)>0 OR LOCATE(?,email)>0 OR LOCATE(?,COALESCE(phone,''))>0)",
      );
      params.push(search, search, search);
    }
    if (status) {
      conditions.push("active=?");
      params.push(status === "Active" ? 1 : 0);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const [[count]] = await pool.execute(
      `SELECT COUNT(*) total FROM users${where}`,
      params,
    );
    const [rows] = await pool.execute(
      `SELECT id,name,email,phone,active,created_at FROM users${where} ORDER BY created_at DESC,id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    return ok(res, {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
        status: row.active ? "Active" : "Inactive",
        createdAt: row.created_at,
      })),
      total: Number(count.total),
      statuses: ["Active", "Inactive"],
      capabilities: { create: false, update: false, delete: false },
    });
  });
  router.get("/dashboard", async (req, res) => {
    const { days } = parse(
      z.object({
        days: z.coerce
          .number()
          .int()
          .refine((value) => [7, 30, 90].includes(value))
          .default(30),
      }),
      req.query,
    );
    const [[customers]] = await pool.execute(
      "SELECT COUNT(*) total FROM users",
    );
    const [[orders]] = await pool.execute(
      "SELECT COUNT(*) total FROM account_orders",
    );
    const [[products]] = await pool.execute('SELECT COUNT(*) total FROM products');
    // Keep different currencies separate rather than adding incompatible amounts.
    const [totals] = await pool.execute(
      "SELECT currency,SUM(total) revenue FROM account_orders WHERE created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY) AND status NOT IN ('cancelled','test') GROUP BY currency",
      [days],
    );
    const currency = totals.length === 1 ? totals[0].currency : null;
    const [sales] = currency
      ? await pool.execute(
          "SELECT DATE_FORMAT(created_at,'%Y-%m-%d') label,SUM(total) revenue FROM account_orders WHERE created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY) AND status NOT IN ('cancelled','test') AND currency=? GROUP BY label ORDER BY label",
          [days, currency],
        )
      : [[]];
    const [recent] = await pool.execute(
      "SELECT o.id,o.order_number,o.created_at,o.total,o.currency,o.status,u.name customer FROM account_orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC,o.id DESC LIMIT 5",
    );
    return ok(res, {
      currency,
      stats: {
        customers: { value: Number(customers.total) },
        orders: { value: Number(orders.total) },
        revenue: {
          value:
            totals.length === 0
              ? 0
              : currency
                ? Number(totals[0].revenue)
                : null,
        },
        products: { value: Number(products.total) },
      },
      sales: sales.map((row) => ({
        label: row.label,
        revenue: Number(row.revenue),
      })),
      recentOrders: recent.map((row) => ({
        id: row.order_number,
        customer: row.customer,
        date: new Date(row.created_at).toISOString().slice(0, 10),
        amount: Number(row.total),
        currency: row.currency,
        status: row.status,
      })),
    });
  });
  return router;
}
