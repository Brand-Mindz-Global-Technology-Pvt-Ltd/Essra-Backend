import { publicReviewsRouter, reviewSummary } from "./review.routes.js";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, ok, fail } from "../http.js";
import { validCategoryImage } from "./category.routes.js";
import {
  productEditorFields,
  productEditorSections,
} from "../productEditor.js";
const row = z
  .object({
    label: z.string().trim().min(1).max(150),
    value: z.string().trim().min(1).max(2000),
  })
  .strict();
export const knowledgeInput = z
  .object({
    faqIntroduction: z.string().trim().max(500).default(""),
    faqs: z.array(row).max(20).default([]),
    servings: z
      .preprocess(
        (v) => (v === "" || v == null ? null : v),
        z.coerce.number().int().min(1).max(1000).nullable(),
      )
      .default(null),
    ingredients: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(100),
            image: z.string().max(80100).refine(validCategoryImage),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    ingredientDeclaration: z.string().trim().max(2000).default(""),
    compositionSource: z.string().trim().max(2000).default(""),
    allergenInformation: z.string().trim().max(1500).default(""),
    nutritionNote: z.string().trim().max(1000).default(""),
    nutritionSource: z
      .string()
      .max(2000)
      .refine((v) => {
        if (!v) return true;
        try {
          const url = new URL(v);
          return url.protocol === "https:" && !url.username && !url.password;
        } catch {
          return false;
        }
      }, "Enter an HTTPS source URL.")
      .default(""),
    nutritionBasis: z.string().trim().max(150).default(""),
    nutrition: z.array(row).max(30).default([]),
    preparation: z
      .array(
        row.extend({
          image: z
            .string()
            .max(80100)
            .refine((v) => !v || validCategoryImage(v))
            .default(""),
          illustration: z.enum(["", "mix", "cook", "serve"]).default(""),
        }),
      )
      .max(12)
      .default([]),
    productInformation: z.array(row).max(30).default([]),
  })
  .strict();
export const productInput = z
  .object({
    knowledge: knowledgeInput.default(() => knowledgeInput.parse({})),
    name: z.string().trim().min(1).max(200),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: z.string().trim().max(5000).default(""),
    image: z
      .string()
      .max(80100)
      .refine(
        validCategoryImage,
        "Upload a JPEG, PNG or WebP image or enter an HTTPS image URL.",
      ),
    gallery: z
      .array(
        z
          .string()
          .max(214000)
          .refine(
            (value) => validCategoryImage(value, 160000),
            "Choose a valid gallery image under 160 KB.",
          ),
      )
      .max(6)
      .default([]),
    family: z
      .string()
      .trim()
      .toLowerCase()
      .max(100)
      .regex(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$/)
      .default(""),
    servings: z
      .preprocess(
        (v) => (v === "" || v == null ? null : v),
        z.coerce.number().int().min(1).max(1000).nullable(),
      )
      .optional(),
    preparationMinutes: z.preprocess(
      (v) => (v === "" || v == null ? null : v),
      z.coerce.number().int().min(1).max(1440).nullable(),
    ),
    preparationLabel: z.string().trim().max(80).default("Preparation Time"),
    shippingText: z.string().trim().max(200).default(""),
    recipeLabel: z.string().trim().max(80).default(""),
    priceNote: z.string().trim().max(100).default(""),
    deliveryText: z.string().trim().max(200).default(""),
    categoryId: z
      .union([z.literal(""), z.string().uuid()])
      .nullable()
      .default(null),
    price: z.coerce
      .number()
      .finite()
      .min(0.01)
      .max(1000000)
      .refine(
        (n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.000001,
        "Use at most two decimal places.",
      ),
    originalPrice: z.preprocess(
      (v) => (v === "" || v == null ? null : v),
      z.coerce.number().finite().min(0).max(1000000).nullable(),
    ),
    weight: z.string().trim().min(1).max(40),
    tone: z.enum(["sage", "peach", "sand", "rose"]).default("sage"),
    status: z.enum(["Active", "Inactive"]).default("Active"),
    availability: z.enum(["In Stock", "Out of Stock"]).default("In Stock"),
    bestSeller: z.boolean().default(false),
    customerFavorite: z.boolean().default(false),
    newArrival: z.boolean().default(false),
    everydayEssential: z.boolean().default(false),
    sortOrder: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict()
  .refine(
    (v) => v.preparationMinutes == null || v.preparationLabel.length > 0,
    {
      path: ["preparationLabel"],
      message:
        "Enter a heading for the preparation card, or clear the minutes to hide it.",
    },
  )
  .refine((v) => v.originalPrice == null || v.originalPrice >= v.price, {
    path: ["originalPrice"],
    message: "Original price must be at least the selling price.",
  });
export function publicProduct(r, includeGallery = false) {
  const savedServings = Number(
    r.servings ??
      (typeof r.knowledge === "string" ? JSON.parse(r.knowledge) : r.knowledge)
        ?.servings,
  );
  return {
    servings:
      Number.isInteger(savedServings) &&
      savedServings > 0 &&
      savedServings <= 1000
        ? savedServings
        : null,
    preparationLabel: r.preparation_label || "",
    shippingText: r.shipping_text || "",
    family: r.family || "",
    preparationMinutes: r.preparation_minutes,
    recipeLabel: r.recipe_label,
    priceNote: r.price_note,
    deliveryText: r.delivery_text,
    ...(includeGallery
      ? {
          knowledge:
            typeof r.knowledge === "string"
              ? JSON.parse(r.knowledge)
              : r.knowledge || {},
          gallery:
            typeof r.gallery === "string"
              ? JSON.parse(r.gallery)
              : r.gallery || [],
        }
      : {}),
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    image: r.image,
    imageAlt: `ESSRA ${r.name} ${r.weight} pack`,
    categoryId: r.category_id || "",
    category: r.category_slug || "",
    categoryName: r.category_name || "Uncategorised",
    price: Number(r.price),
    originalPrice: r.original_price == null ? null : Number(r.original_price),
    currency: "INR",
    weight: r.weight,
    tone: r.tone,
    inStock: Boolean(r.in_stock),
    status: r.active ? "Active" : "Inactive",
    availability: r.in_stock ? "In Stock" : "Out of Stock",
    bestSeller: Boolean(r.best_seller),
    customerFavorite: Boolean(r.customer_favorite),
    newArrival: Boolean(r.new_arrival),
    everydayEssential: Boolean(r.everyday_essential),
    tabs: [
      r.best_seller && "best-sellers",
      r.customer_favorite && "favourites",
      r.new_arrival && "new-arrivals",
    ].filter(Boolean),
    sortOrder: r.sort_order,
  };
}
const summaryColumns =
  "p.id,p.slug,p.name,p.description,p.image,p.category_id,p.price,p.original_price,p.weight,p.tone,p.active,p.in_stock,p.best_seller,p.customer_favorite,p.new_arrival,p.everyday_essential,p.sort_order,p.family,p.preparation_minutes,p.recipe_label,p.price_note,p.delivery_text,p.preparation_label,p.shipping_text,JSON_EXTRACT(p.knowledge,'$.servings') servings";
const source = "FROM products p LEFT JOIN category c ON c.id=p.category_id";
export function productRouter(pool, { publicRead = false } = {}) {
  const router = Router();
  if (publicRead) router.use("/:productId/reviews", publicReviewsRouter(pool));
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
    const clauses = publicRead
        ? ["p.active=1", "(c.id IS NULL OR c.active=1)"]
        : [],
      params = [];
    if (search) {
      clauses.push("(LOCATE(?,p.name)>0 OR LOCATE(?,p.slug)>0)");
      params.push(search, search);
    }
    if (!publicRead && status) {
      clauses.push("p.active=?");
      params.push(status === "Active" ? 1 : 0);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const [[count]] = await pool.execute(
      `SELECT COUNT(*) total ${source}${where}`,
      params,
    );
    const [rows] = await pool.execute(
      `SELECT ${summaryColumns},c.name category_name,c.slug category_slug ${source}${where} ORDER BY p.sort_order,p.created_at,p.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      params,
    );
    const result = {
      items: rows.map((row) => publicProduct(row)),
      total: Number(count.total),
      page,
      pageSize,
    };
    if (!publicRead) {
      const [categories] = await pool.execute(
        "SELECT id,name FROM category ORDER BY sort_order,name,id",
      );
      result.statuses = ["Active", "Inactive"];
      result.capabilities = { create: true, update: true, delete: true };
      result.fields = productEditorFields(categories);
      result.editorSections = productEditorSections;
    }
    return ok(res, result);
  });
  router.get("/:key", async (req, res) => {
    const key = parse(z.string().trim().min(1).max(120), req.params.key);
    const condition = publicRead
      ? "p.slug=? AND p.active=1 AND (c.id IS NULL OR c.active=1)"
      : "p.id=?";
    const [rows] = await pool.execute(
      `SELECT p.*,c.name category_name,c.slug category_slug ${source} WHERE ${condition}`,
      [key],
    );
    if (!rows.length) fail(404, "NOT_FOUND", "Product not found.");
    const product = publicProduct(rows[0], true);
    if (publicRead) {
      const [variants] = product.family
        ? await pool.execute(
            `SELECT ${summaryColumns},c.name category_name,c.slug category_slug ${source} WHERE p.family=? AND p.active=1 AND (c.id IS NULL OR c.active=1) ORDER BY p.price,p.id`,
            [product.family],
          )
        : [rows];
      product.variants = variants.map((row) => publicProduct(row));
    }
    if (publicRead) {
      const summary = await reviewSummary(pool, product.id);
      product.rating = summary.average;
      product.reviewCount = summary.total;
    }
    return ok(res, product);
  });
  if (publicRead) return router;
  async function save(req, res) {
    const input = parse(productInput, req.body),
      id = req.params.id
        ? parse(z.string().min(1).max(100), req.params.id)
        : randomUUID();
    if (input.categoryId) {
      const [rows] = await pool.execute("SELECT id FROM category WHERE id=?", [
        input.categoryId,
      ]);
      if (!rows.length)
        fail(422, "INVALID_CATEGORY", "Choose an existing category.");
    }
    if (req.params.id) {
      const [rows] = await pool.execute("SELECT id FROM products WHERE id=?", [
        id,
      ]);
      if (!rows.length) fail(404, "NOT_FOUND", "Product not found.");
    }
    const values = [
      input.name,
      input.slug,
      input.description,
      input.image,
      input.categoryId || null,
      input.price,
      input.originalPrice,
      input.weight,
      input.tone,
      input.status === "Active" ? 1 : 0,
      input.availability === "In Stock" ? 1 : 0,
      input.bestSeller ? 1 : 0,
      input.customerFavorite ? 1 : 0,
      input.newArrival ? 1 : 0,
      input.everydayEssential ? 1 : 0,
      input.sortOrder,
      JSON.stringify(input.gallery),
      input.family || null,
      input.preparationMinutes,
      input.recipeLabel || null,
      input.priceNote || null,
      input.deliveryText || null,
      input.preparationLabel,
      input.shippingText || null,
      JSON.stringify({
        ...input.knowledge,
        ...(input.servings !== undefined ? { servings: input.servings } : {}),
      }),
    ];
    if (req.params.id)
      await pool.execute(
        "UPDATE products SET name=?,slug=?,description=?,image=?,category_id=?,price=?,original_price=?,weight=?,tone=?,active=?,in_stock=?,best_seller=?,customer_favorite=?,new_arrival=?,everyday_essential=?,sort_order=?,gallery=?,family=?,preparation_minutes=?,recipe_label=?,price_note=?,delivery_text=?,preparation_label=?,shipping_text=?,knowledge=? WHERE id=?",
        [...values, id],
      );
    else
      await pool.execute(
        "INSERT INTO products(name,slug,description,image,category_id,price,original_price,weight,tone,active,in_stock,best_seller,customer_favorite,new_arrival,everyday_essential,sort_order,gallery,family,preparation_minutes,recipe_label,price_note,delivery_text,preparation_label,shipping_text,knowledge,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [...values, id],
      );
    return ok(res, { id }, req.params.id ? 200 : 201);
  }
  router.post("/", save);
  router.patch("/:id", save);
  router.delete("/:id", async (req, res) => {
    const id = parse(z.string().min(1).max(100), req.params.id);
    const [result] = await pool.execute("DELETE FROM products WHERE id=?", [
      id,
    ]);
    if (!result.affectedRows) fail(404, "NOT_FOUND", "Product not found.");
    return res.status(204).end();
  });
  return router;
}
