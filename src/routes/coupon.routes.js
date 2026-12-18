import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, ok, fail } from "../http.js";
import { transaction } from "../db.js";
import { couponInput } from "../coupons.js";
import { isAllowedAdminEmail } from "../adminAccess.js";
import { safeEqual } from "../security.js";
const date = (value) =>
  value ? new Date(value).toISOString().slice(0, 16) : "";
const dto = (row, targets) => ({
  id: row.id,
  code: row.code,
  name: row.name,
  discountType: row.discount_type,
  discountValue: Number(row.discount_value),
  scope: row.scope,
  minimumSpend: Number(row.minimum_spend),
  maximumDiscount:
    row.maximum_discount == null ? "" : Number(row.maximum_discount),
  startsAt: date(row.starts_at),
  expiresAt: date(row.expires_at),
  usageLimit: row.usage_limit ?? "",
  perCustomerLimit: row.per_customer_limit ?? "",
  status: row.active ? "Active" : "Inactive",
  revision: Number(row.revision),
  productIds: targets
    .filter((target) => target.coupon_id === row.id)
    .map((target) => target.product_id),
  uses: Number(row.uses || 0),
});
export function couponRouter(pool) {
  const router = Router();
  router.get("/", async (req, res) => {
    const { page, pageSize, search, status } = parse(
      z.object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        search: z.string().trim().max(100).default(""),
        status: z.enum(["", "Active", "Inactive"]).default(""),
      }),
      req.query,
    );
    const where = [],
      args = [];
    if (search) {
      where.push("(LOCATE(?,c.code)>0 OR LOCATE(?,c.name)>0)");
      args.push(search, search);
    }
    if (status) {
      where.push("c.active=?");
      args.push(status === "Active" ? 1 : 0);
    }
    const filter = where.length ? " WHERE " + where.join(" AND ") : "";
    const [[count]] = await pool.execute(
      "SELECT COUNT(*) total FROM coupons c" + filter,
      args,
    );
    const [rows] = await pool.execute(
      `SELECT c.*,c.redeemed_count uses FROM coupons c${filter} ORDER BY c.created_at DESC,c.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      args,
    );
    const [targets] = rows.length
      ? await pool.execute(
          `SELECT coupon_id,product_id FROM coupon_products WHERE coupon_id IN (${rows.map(() => "?").join(",")})`,
          rows.map((row) => row.id),
        )
      : [[]];
    const [products] = await pool.execute(
      "SELECT id,name FROM products ORDER BY name,id",
    );
    const field = (name, label, type = "text", extra = {}) => ({
      name,
      label,
      type,
      ...extra,
    });
    return ok(res, {
      items: rows.map((row) => dto(row, targets)),
      total: Number(count.total),
      statuses: ["Active", "Inactive"],
      capabilities: { create: true, update: true, delete: false },
      editorSections: [
        {
          id: "coupon",
          label: "Coupon rules",
          description:
            "INR only. One coupon per order. Start and expiry times are UTC. Usage is counted when an order is created and is not automatically restored on cancellation or refund.",
        },
      ],
      fields: [
        field("code", "Coupon code", "text", {
          required: true,
          hint: "3?32 letters/numbers, hyphens or underscores. Cannot change after creation.",
        }),
        field("name", "Offer name", "text", { required: true }),
        field("discountType", "Discount type", "select", {
          required: true,
          defaultValue: "Percentage",
          options: ["Percentage", "Fixed"].map((value) => ({
            value,
            label: value === "Fixed" ? "Fixed amount (?)" : value,
          })),
        }),
        field("discountValue", "Discount value (% or ?)", "number", {
          required: true,
        }),
        field("scope", "Applies to", "select", {
          required: true,
          defaultValue: "All",
          options: [
            { value: "All", label: "All products" },
            { value: "Selected", label: "Selected products" },
          ],
        }),
        field("productIds", "Eligible products", "multiselect", {
          options: products.map((product) => ({
            value: product.id,
            label: product.name,
          })),
          hint: "Required for Selected products; ignored for All products. Use Ctrl/Cmd to choose multiple.",
        }),
        field("minimumSpend", "Minimum cart subtotal (?)", "number", {
          defaultValue: 0,
        }),
        field("maximumDiscount", "Maximum discount (?, optional)", "number"),
        field("startsAt", "Starts at (UTC, optional)", "datetime-local"),
        field("expiresAt", "Expires at (UTC, optional)", "datetime-local"),
        field("usageLimit", "Total use limit (optional)", "number"),
        field("perCustomerLimit", "Uses per customer (optional)", "number"),
        field("status", "Status", "select", {
          defaultValue: "Active",
          options: ["Active", "Inactive"].map((value) => ({
            value,
            label: value,
          })),
        }),
        field("revision", "Revision", "hidden", { defaultValue: 0 }),
      ].map((item) => ({ ...item, section: "coupon" })),
    });
  });
  async function save(req, res) {
    const input = parse(couponInput, req.body),
      id = req.params.id
        ? parse(z.string().uuid(), req.params.id)
        : randomUUID();
    try {
      await transaction(pool, async (c) => {
        const [[admin]] = await c.execute(
          "SELECT id,email,active FROM admin WHERE id=? FOR UPDATE",
          [req.admin.id],
        );
        if (!admin?.active || !isAllowedAdminEmail(admin.email))
          fail(
            401,
            "ADMIN_UNAUTHENTICATED",
            "Please sign in to the admin panel.",
          );
        const [sessions] = await c.execute(
          "SELECT csrf_token FROM admin_sessions WHERE admin_id=? AND expires_at>UTC_TIMESTAMP()",
          [req.admin.id],
        );
        if (
          !sessions.some((session) =>
            safeEqual(req.get("X-CSRF-Token"), session.csrf_token),
          )
        )
          fail(403, "CSRF_INVALID", "A valid admin session is required.");
        if (req.params.id) {
          const [[current]] = await c.execute(
            "SELECT * FROM coupons WHERE id=? FOR UPDATE",
            [id],
          );
          if (!current) fail(404, "NOT_FOUND", "Coupon not found.");
          if (current.revision !== input.revision)
            fail(
              409,
              "STALE_COUPON",
              "This coupon changed. Reload before saving.",
            );
          if (current.code !== input.code)
            fail(
              422,
              "COUPON_CODE_IMMUTABLE",
              "Coupon codes cannot change. Create another offer instead.",
            );
        }
        const targets = input.scope === "Selected" ? input.productIds : [];
        if (targets.length) {
          const [products] = await c.execute(
            `SELECT id FROM products WHERE id IN (${targets.map(() => "?").join(",")})`,
            targets,
          );
          if (products.length !== targets.length)
            fail(
              422,
              "INVALID_PRODUCTS",
              "Some selected products no longer exist. Reload the editor.",
            );
        }
        const values = [
          input.code,
          input.name,
          input.discountType,
          input.discountValue,
          input.scope,
          input.minimumSpend,
          input.maximumDiscount,
          input.startsAt?.replace("T", " ") || null,
          input.expiresAt?.replace("T", " ") || null,
          input.usageLimit,
          input.perCustomerLimit,
          input.status === "Active" ? 1 : 0,
          req.admin.id,
        ];
        if (req.params.id)
          await c.execute(
            "UPDATE coupons SET code=?,name=?,discount_type=?,discount_value=?,scope=?,minimum_spend=?,maximum_discount=?,starts_at=?,expires_at=?,usage_limit=?,per_customer_limit=?,active=?,updated_by=?,revision=revision+1 WHERE id=?",
            [...values, id],
          );
        else
          await c.execute(
            "INSERT INTO coupons(code,name,discount_type,discount_value,scope,minimum_spend,maximum_discount,starts_at,expires_at,usage_limit,per_customer_limit,active,updated_by,created_by,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [...values, req.admin.id, id],
          );
        await c.execute("DELETE FROM coupon_products WHERE coupon_id=?", [id]);
        for (const productId of targets)
          await c.execute(
            "INSERT INTO coupon_products(coupon_id,product_id) VALUES(?,?)",
            [id, productId],
          );
      });
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY")
        fail(409, "COUPON_EXISTS", "This coupon code is already in use.");
      if (error.code === "ER_NO_REFERENCED_ROW_2")
        fail(
          422,
          "INVALID_PRODUCTS",
          "Selected products changed. Reload the editor.",
        );
      throw error;
    }
    return ok(res, { id }, req.params.id ? 200 : 201);
  }
  router.post("/", save);
  router.patch("/:id", save);
  return router;
}
