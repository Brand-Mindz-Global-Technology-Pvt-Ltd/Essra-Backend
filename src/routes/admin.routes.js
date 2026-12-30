import { couponRouter } from './coupon.routes.js';
import { adminReviewsRouter } from './review.routes.js';
import { orderFinancialRouter } from './orderFinancial.routes.js';
import { orderChannelDetails } from '../orderChannel.js';
import { adminOrderDetails } from '../adminOrderDetails.js';
import { Router } from "express";
import { z } from "zod";
import { parse, ok } from "../http.js";
import { categoryRouter } from "./category.routes.js";
import { customerRouter } from './customer.routes.js';
import { productRouter } from './product.routes.js';
import { enquiryRouter } from './enquiry.routes.js';
import { adminBlogRouter } from './blog.routes.js';
import { adminPaymentRouter } from './payment.routes.js';
import { adminRecipeRouter } from './recipe.routes.js';
import { publicOrderNumber } from '../orderNumber.js';
import { offlineOrderRouter } from './offlineOrder.routes.js';
import { randomUUID } from 'node:crypto';

const paging = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  status: z.enum(["", "Active", "Inactive"]).default(""),
});

export function adminRouter(pool, config, authenticate) {
  const router = Router();
  router.use(authenticate);
  router.use('/offers',couponRouter(pool));
  router.use('/enquiries', enquiryRouter(pool));
  router.use('/blogs', adminBlogRouter(pool));
  router.use('/recipes', adminRecipeRouter(pool));
  router.use('/payments', adminPaymentRouter(pool, config));
  router.use('/offline-orders', offlineOrderRouter(pool, config));
  router.get('/product-issues',async(req,res)=>{
    const {page,pageSize}=parse(paging,req.query);
    const [[count]]=await pool.execute('SELECT COUNT(*) total FROM customer_product_issues');
    const [items]=await pool.execute(`SELECT r.id,r.order_id orderId,r.user_id customerId,r.item_id itemId,r.issue_type issueType,r.description,r.created_at createdAt FROM customer_product_issues r ORDER BY r.created_at DESC,r.id DESC LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
    return ok(res,{items,total:Number(count.total),page,pageSize});
  });
  router.use("/orders", orderFinancialRouter(pool,config));
  router.use("/categories", categoryRouter(pool));
  router.use('/products/:productId/reviews',adminReviewsRouter(pool));
  router.use('/products',productRouter(pool));
  const orderListFilters = paging.extend({
    status: z.string().trim().max(30).default(""),
    channel: z.enum(["", "Online", "Manual", "Others"]).default(""),
    orderId: z.string().trim().max(100).default(""),
    customerId: z.string().trim().max(100).default(""),
    customerType: z.enum(["", "B2B", "B2C", "Unverified"]).default(""),
    customerGroup: z.string().trim().max(80).default(""),
    orderType: z.enum(["", "ORDER", "RETURN", "REPLACE", "CREDIT", "DEBIT"]).default(""),
    salesOrg: z.string().trim().regex(/^(?:[A-Z0-9_-]{2,20})?$/).default(""),
    createdFrom: z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).default(""),
    createdTo: z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).default(""),
  }).strict();
  const orderConditions = ({ search, status, channel, orderId, customerId, customerType, customerGroup, orderType, salesOrg, createdFrom, createdTo }) => {
    const conditions = ["COALESCE(o.payment_environment,'production')<>'sandbox'", "LOWER(COALESCE(o.payment_status,''))<>'test_paid'"], params = [];
    if (search) {
      conditions.push("(LOCATE(?,CONCAT('ESSRA-',LPAD(o.public_order_number,6,'0')))>0 OR LOCATE(?,o.order_number)>0 OR LOCATE(?,u.name)>0 OR LOCATE(?,u.email)>0)");
      params.push(search, search, search, search);
    }
    if (orderId) { conditions.push("(LOWER(CONCAT('ESSRA-',LPAD(o.public_order_number,6,'0'))) LIKE LOWER(?) OR LOWER(o.order_number) LIKE LOWER(?))"); params.push(`%${orderId}%`, `%${orderId}%`); }
    if (customerId) { conditions.push("LOWER(CONCAT('essra-',LPAD(u.customer_number,2,'0'))) LIKE LOWER(?)"); params.push(`%${customerId}%`); }
    if (customerType === "Unverified") conditions.push("o.customer_type IS NULL");
    else if (customerType) { conditions.push("o.customer_type=?"); params.push(customerType); }
    if (customerGroup) { conditions.push("LOWER(COALESCE(o.customer_group,'')) LIKE LOWER(?)"); params.push(`%${customerGroup}%`); }
    if (orderType) { conditions.push("o.order_type=?"); params.push(orderType); }
    if (salesOrg) { conditions.push("o.sales_org=?"); params.push(salesOrg); }
    if (status) { conditions.push("o.fulfillment_status=?"); params.push(status); }
    if (channel) { conditions.push("o.order_channel=?"); params.push(channel); }
    if (createdFrom) { conditions.push("o.created_at>=CONCAT(?, ' 00:00:00')"); params.push(createdFrom); }
    if (createdTo) { conditions.push("o.created_at<DATE_ADD(CONCAT(?, ' 00:00:00'), INTERVAL 1 DAY)"); params.push(createdTo); }
    return { where: ` WHERE ${conditions.join(" AND ")}`, params };
  };
  const orderRowsSql = `SELECT o.id,o.order_number,o.public_order_number,o.total,o.currency,o.created_at,DATE_FORMAT(o.created_at,'%Y-%m-%d') created_date,DATE_FORMAT(o.created_at,'%H:%i:%s') created_time,o.fulfillment_status status,o.order_channel,o.order_type,o.sales_org,o.customer_group,
      CASE WHEN finance.paid>0 AND finance.refunded>=finance.paid THEN 'refunded'
           WHEN finance.refunded>0 THEN 'partially_refunded' ELSE o.payment_status END payment_status,
      o.payment_method,o.payment_environment,u.name customer,u.customer_number,o.customer_type
    FROM account_orders o JOIN users u ON u.id=o.user_id
    LEFT JOIN (
      SELECT order_id,
             SUM(CASE WHEN kind='Payment' AND status='Completed' THEN amount ELSE 0 END) paid,
             SUM(CASE WHEN kind='Refund' AND status='Completed' THEN amount ELSE 0 END) refunded
      FROM (SELECT order_id,kind,status,amount FROM cashfree_payment_transactions
            UNION ALL SELECT order_id,kind,status,amount FROM order_financial_records) verified_transactions
      GROUP BY order_id
    ) finance ON finance.order_id=o.id`;
  const orderCountSource = "FROM account_orders o JOIN users u ON u.id=o.user_id";
  const csvCell = (value) => `"${String(value ?? "").replace(/^[=+@-]/, "'$&").replaceAll('"', '""')}"`;
  const orderCsvColumns = [["number", "Order ID"], ["customerId", "Customer ID"], ["customer", "Customer"], ["customerType", "Customer Type"], ["customerGroup", "Customer Group"], ["orderType", "Order Type"], ["salesOrg", "Sales Org"], ["channel", "Order Channel"], ["status", "Status"], ["paymentStatus", "Payment Status"], ["createdDate", "Created Date"], ["createdTime", "Created Time"], ["total", "Total"], ["currency", "Currency"]];
  const orderCsvRow = (row) => {
    const values = {
      number: publicOrderNumber(row.public_order_number, row.order_number),
      customerId: `essra-${String(row.customer_number ?? "").padStart(2, "0")}`,
      customer: row.customer,
      customerType: row.customer_type || "Unverified",
      customerGroup: row.customer_group || "Not assigned",
      orderType: row.order_type || "ORDER",
      salesOrg: row.sales_org || "CHEN",
      channel: orderChannelDetails(row.order_channel).channelLabel,
      status: row.status,
      paymentStatus: row.payment_status,
      createdDate: row.created_date,
      createdTime: row.created_time,
      total: Number(row.total).toFixed(2),
      currency: row.currency,
    };
    return orderCsvColumns.map(([key]) => csvCell(values[key])).join(",") + "\r\n";
  };
  router.get("/orders/export", async (req, res) => {
    const query = parse(orderListFilters.omit({ page: true, pageSize: true }), req.query);
    if (query.createdFrom && query.createdTo && query.createdFrom > query.createdTo) {
      return res.status(422).json({ error: { code: "INVALID_DATE_RANGE", message: "From date must be on or before the To date." } });
    }
    const { where, params } = orderConditions(query);
    const connection = await pool.getConnection();
    try {
      await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await connection.query("START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT");
      res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="essra-orders.csv"', "Cache-Control": "no-store" });
      await new Promise((resolve, reject) => res.write("\uFEFF" + orderCsvColumns.map(([, label]) => csvCell(label)).join(",") + "\r\n", (error) => error ? reject(error) : resolve()));
      let offset = 0;
      while (true) {
        const [batch] = await connection.execute(`${orderRowsSql}${where} ORDER BY o.created_at DESC,o.id DESC LIMIT 500 OFFSET ${offset}`, params);
        if (!batch.length) break;
        for (const row of batch) await new Promise((resolve, reject) => res.write(orderCsvRow(row), (error) => error ? reject(error) : resolve()));
        offset += batch.length;
        if (batch.length < 500) break;
      }
      await connection.commit();
      res.end();
    } catch (error) {
      await connection.rollback();
      if (res.headersSent) res.destroy(); else throw error;
    } finally { connection.release(); }
  });
  router.get("/orders/:id", async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    return ok(res,await adminOrderDetails(pool,id));
  });
  router.patch("/orders/:id/fulfillment", async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const input = parse(z.object({
      status: z.enum(["pending", "confirmed", "processing", "shipped", "in_transit", "delivered", "cancelled", "return_requested", "returned"]),
      trackingNumber: z.string().trim().max(100).optional(),
      shippingProvider: z.string().trim().max(100).optional(),
      note: z.string().trim().max(500).optional(),
    }).strict(), req.body);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        "SELECT fulfillment_status,tracking_number,shipping_provider FROM account_orders WHERE id=? AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid' FOR UPDATE",
        [id],
      );
      if (!rows.length) fail(404, "NOT_FOUND", "Order not found.");
      const order = rows[0];
      const transitions = {
        pending: ["confirmed", "cancelled"],
        confirmed: ["processing", "cancelled"],
        processing: ["shipped", "cancelled"],
        shipped: ["in_transit", "delivered", "return_requested"],
        in_transit: ["delivered", "return_requested"],
        delivered: ["return_requested"],
        return_requested: ["returned", "delivered"],
        cancelled: [],
        returned: [],
      };
      const statusChanged = input.status !== order.fulfillment_status;
      if (statusChanged && !transitions[order.fulfillment_status]?.includes(input.status)) {
        fail(409, "INVALID_FULFILLMENT_TRANSITION", `Order cannot move from ${order.fulfillment_status} to ${input.status}.`);
      }
      const trackingNumber = input.trackingNumber ?? order.tracking_number;
      const shippingProvider = input.shippingProvider ?? order.shipping_provider;
      if (["shipped", "in_transit"].includes(input.status) && !trackingNumber) {
        fail(422, "TRACKING_REQUIRED", "Add a tracking number before marking this order as shipped or in transit.");
      }
      if (statusChanged && ["cancelled", "return_requested", "returned"].includes(input.status) && !input.note) {
        fail(422, "STATUS_NOTE_REQUIRED", "Add a short note explaining this cancellation or return status.");
      }
      if (!statusChanged && trackingNumber === order.tracking_number && shippingProvider === order.shipping_provider) {
        fail(422, "NO_FULFILLMENT_CHANGES", "Choose a new status or update the delivery details.");
      }
      await connection.execute(
        `UPDATE account_orders
         SET fulfillment_status=?,tracking_number=?,shipping_provider=?,
             shipped_at=CASE WHEN ? AND ? IN ('shipped','in_transit') THEN COALESCE(shipped_at,UTC_TIMESTAMP()) ELSE shipped_at END,
             delivered_at=CASE WHEN ?='delivered' THEN COALESCE(delivered_at,UTC_TIMESTAMP()) ELSE delivered_at END
         WHERE id=?`,
        [input.status, trackingNumber || null, shippingProvider || null, statusChanged, input.status, input.status, id],
      );
      await connection.execute(
        `INSERT INTO account_order_fulfillment_events
           (id,order_id,previous_status,fulfillment_status,tracking_number,shipping_provider,note,changed_by)
         VALUES(?,?,?,?,?,?,?,?)`,
        [randomUUID(), id, order.fulfillment_status, input.status, trackingNumber || null, shippingProvider || null, input.note || null, req.admin.id],
      );
      await connection.commit();
      return ok(res, await adminOrderDetails(pool, id));
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  });
  router.get("/orders", async (req, res) => {
    const query = parse(orderListFilters, req.query);
    const { page, pageSize } = query;
    if (query.createdFrom && query.createdTo && query.createdFrom > query.createdTo) {
      return res.status(422).json({ error: { code: "INVALID_DATE_RANGE", message: "From date must be on or before the To date." } });
    }
    const { where, params } = orderConditions(query);
    const [[count]] = await pool.execute(`SELECT COUNT(*) total ${orderCountSource}${where}`, params);
    const [rows] = await pool.execute(
      `${orderRowsSql}${where} ORDER BY o.created_at DESC,o.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    const [statuses] = await pool.execute("SELECT DISTINCT fulfillment_status status FROM account_orders WHERE COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid' ORDER BY fulfillment_status");
    return ok(res, {
      items: rows.map(row => ({
        id: row.id,
        number: publicOrderNumber(row.public_order_number, row.order_number),
        ...orderChannelDetails(row.order_channel),
        customer: row.customer,
        customerType: row.customer_type || "Unverified",
        customerGroup: row.customer_group || "Not assigned",
        orderType: row.order_type || "ORDER",
        salesOrg: row.sales_org || "CHEN",
        total: Number(row.total),
        currency: row.currency,
        createdAt: row.created_at,
        createdDate: row.created_date,
        createdTime: row.created_time,
        status: row.status,
        paymentStatus: row.payment_status,
        paymentMethod: row.payment_method,
        paymentEnvironment: row.payment_environment,
        testPayment: row.payment_environment === 'sandbox',
      })),
      total: Number(count.total), page, pageSize,
      statuses: statuses.map(row => row.status),
      capabilities: { create: false, update: false, delete: false },
    });
  });
  router.use('/customers', customerRouter(pool));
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
      "SELECT currency,SUM(total) revenue FROM account_orders WHERE created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY) AND status NOT IN ('cancelled','test') AND (payment_environment IS NULL OR payment_environment='production') GROUP BY currency",
      [days],
    );
    const currency = totals.length === 1 ? totals[0].currency : null;
    const [sales] = currency
      ? await pool.execute(
          "SELECT DATE_FORMAT(created_at,'%Y-%m-%d') label,SUM(total) revenue FROM account_orders WHERE created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY) AND status NOT IN ('cancelled','test') AND (payment_environment IS NULL OR payment_environment='production') AND currency=? GROUP BY label ORDER BY label",
          [days, currency],
        )
      : [[]];
    const [recent] = await pool.execute(
      "SELECT o.id,o.order_number,o.public_order_number,o.created_at,o.total,o.currency,o.status,u.name customer FROM account_orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC,o.id DESC LIMIT 5",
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
        id: publicOrderNumber(row.public_order_number, row.order_number),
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
