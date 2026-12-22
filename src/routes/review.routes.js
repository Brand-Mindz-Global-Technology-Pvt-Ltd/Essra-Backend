import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { parse, ok, fail } from "../http.js";
import { transaction } from "../db.js";
import { lockCheckoutSession } from "../customerSession.js";
import { isAllowedAdminEmail } from "../adminAccess.js";

export const reviewInput = z
  .object({
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(10).max(2000),
  })
  .strict();
const pageInput = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10),
});
export async function reviewSummary(pool, productId) {
  const [rows] = await pool.execute(
    "SELECT rating,COUNT(*) count FROM product_reviews WHERE product_id=? AND status='Approved' GROUP BY rating",
    [productId],
  );
  const distribution = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, 0]));
  let total = 0,
    weighted = 0;
  for (const row of rows) {
    const n = Number(row.count),
      rating = Number(row.rating);
    distribution[rating] = n;
    total += n;
    weighted += n * rating;
  }
  const [[verified]] = await pool.execute(
    "SELECT COUNT(*) count FROM product_reviews WHERE product_id=? AND status='Approved' AND verified_buyer=TRUE",
    [productId],
  );
  return {
    total,
    average: total ? weighted / total : null,
    verifiedCount: Number(verified?.count || 0),
    distribution,
  };
}
const mapReview = (r) => ({
  id: r.id,
  authorName: r.author_name,
  rating: Number(r.rating),
  comment: r.comment,
  verifiedBuyer: Boolean(r.verified_buyer),
  createdAt: r.created_at,
  status: r.status,
  revision: Number(r.revision),
});
async function publicProductId(pool, key) {
  const [rows] = await pool.execute(
    "SELECT p.id FROM products p LEFT JOIN category c ON c.id=p.category_id WHERE (p.id=? OR p.slug=?) AND p.active=TRUE AND (c.id IS NULL OR c.active=TRUE)",
    [key, key],
  );
  if (!rows.length) fail(404, "NOT_FOUND", "Product not found.");
  return rows[0].id;
}
export function publicReviewsRouter(pool) {
  const router = Router({ mergeParams: true });
  router.get("/", async (req, res) => {
    const key = parse(z.string().min(1).max(120), req.params.productId),
      id = await publicProductId(pool, key),
      { page, pageSize } = parse(pageInput, req.query);
    const summary = await reviewSummary(pool, id);
    const [rows] = await pool.execute(
      `SELECT id,author_name,rating,comment,verified_buyer,created_at FROM product_reviews WHERE product_id=? AND status='Approved' ORDER BY created_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      [id],
    );
    res.set("Cache-Control", "no-store");
    return ok(res, {
      items: rows.map((r) => {
        const { status, revision, ...item } = mapReview(r);
        return item;
      }),
      summary,
      page,
      pageSize,
    });
  });
  return router;
}
export function customerReviewsRouter(pool) {
  const router = Router({ mergeParams: true });
  const limiter = rateLimit({
    windowMs: 3600000,
    limit: 10,
    keyGenerator: (req) => req.user.id,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) =>
      res
        .status(429)
        .json({
          error: {
            code: "REVIEW_RATE_LIMITED",
            message: "Too many review attempts. Please try again later.",
            requestId: req.id,
          },
        }),
  });
  router.post("/", limiter, async (req, res) => {
    const key = parse(z.string().min(1).max(120), req.params.productId),
      input = parse(reviewInput, req.body),
      id = randomUUID();
    try {
      await transaction(pool, async (c) => {
        await lockCheckoutSession(c, req.user, req.get("X-CSRF-Token"));
        const productId = await publicProductId(c, key);
        const [[buyer]] = await c.execute(
          "SELECT EXISTS(SELECT 1 FROM account_order_items i JOIN account_orders o ON o.id=i.order_id WHERE o.user_id=? AND i.product_id=? AND o.status='delivered' AND COALESCE(o.payment_environment,'production')<>'sandbox') verified",
          [req.user.id, productId],
        );
        const [[customer]] = await c.execute(
          "SELECT name FROM users WHERE id=?",
          [req.user.id],
        );
        const name =
          String(customer?.name?.includes("@") ? "Customer" : customer?.name || "Customer")
            .trim()
            .split(/\s+/)[0]
            .slice(0, 100) || "Customer";
        await c.execute(
          "INSERT INTO product_reviews(id,product_id,user_id,author_name,rating,comment,verified_buyer) VALUES(?,?,?,?,?,?,?)",
          [
            id,
            productId,
            req.user.id,
            name,
            input.rating,
            input.comment,
            buyer.verified ? 1 : 0,
          ],
        );
      });
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY")
        fail(
          409,
          "REVIEW_EXISTS",
          "You have already submitted a review for this product.",
        );
      throw error;
    }
    return ok(
      res,
      {
        id,
        status: "Pending",
        message:
          "Thank you. Your review has been sent to our team for approval.",
      },
      201,
    );
  });
  return router;
}
export function adminReviewsRouter(pool) {
  const router = Router({ mergeParams: true });
  router.get("/", async (req, res) => {
    const productId = parse(z.string().min(1).max(100), req.params.productId),
      { page, pageSize } = parse(pageInput, req.query),
      status = parse(
        z.enum(["", "Pending", "Approved", "Rejected"]).default(""),
        req.query.status,
      );
    const [products] = await pool.execute(
      "SELECT id FROM products WHERE id=?",
      [productId],
    );
    if (!products.length) fail(404, "NOT_FOUND", "Product not found.");
    const where = "WHERE product_id=?" + (status ? " AND status=?" : ""),
      params = status ? [productId, status] : [productId];
    const [[count]] = await pool.execute(
      "SELECT COUNT(*) total FROM product_reviews " + where,
      params,
    );
    const [rows] = await pool.execute(
      `SELECT id,author_name,rating,comment,verified_buyer,created_at,status,revision FROM product_reviews ${where} ORDER BY created_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    return ok(res, {
      items: rows.map(mapReview),
      total: Number(count.total),
      page,
      pageSize,
    });
  });
  router.patch("/:reviewId", async (req, res) => {
    const productId = parse(z.string().min(1).max(100), req.params.productId),
      reviewId = parse(z.string().uuid(), req.params.reviewId),
      input = parse(
        z
          .object({
            status: z.enum(["Approved", "Rejected"]),
            expectedRevision: z.number().int().positive(),
          })
          .strict(),
        req.body,
      );
    await transaction(pool, async (c) => {
      const [[admin]] = await c.execute(
        "SELECT id,email,active FROM admin WHERE id=? FOR UPDATE",
        [req.admin.id],
      );
      if (!admin?.active || !isAllowedAdminEmail(admin.email))
        fail(401, "ADMIN_UNAUTHENTICATED", "Please sign in again.");
      const [sessions] = await c.execute(
        "SELECT admin_id FROM admin_sessions WHERE admin_id=? AND csrf_token=? AND expires_at>UTC_TIMESTAMP() FOR UPDATE",
        [req.admin.id, req.get("X-CSRF-Token")],
      );
      if (!sessions.length)
        fail(401, "ADMIN_UNAUTHENTICATED", "Your session has expired.");
      const [[review]] = await c.execute(
        "SELECT status,revision FROM product_reviews WHERE id=? AND product_id=? FOR UPDATE",
        [reviewId, productId],
      );
      if (!review) fail(404, "NOT_FOUND", "Review not found.");
      if (Number(review.revision) !== input.expectedRevision)
        fail(
          409,
          "REVIEW_CHANGED",
          "This review has changed. Refresh before trying again.",
        );
      if (review.status === input.status) return;
      await c.execute(
        "UPDATE product_reviews SET status=?,revision=revision+1,moderated_by=?,moderated_at=UTC_TIMESTAMP() WHERE id=? AND product_id=?",
        [input.status, req.admin.id, reviewId, productId],
      );
      await c.execute(
        "INSERT INTO product_review_events(id,review_id,admin_id,previous_status,next_status) VALUES(?,?,?,?,?)",
        [randomUUID(), reviewId, req.admin.id, review.status, input.status],
      );
    });
    return ok(res, { status: input.status });
  });
  return router;
}
