import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  productRouter,
  productInput,
  publicProduct,
} from "../src/routes/product.routes.js";
import { adminRouter } from "../src/routes/admin.routes.js";
import { errorHandler } from "../src/http.js";
const input = {
  name: "New Rice Flour",
  slug: "new-rice-flour",
  description: "Fine rice flour",
  image: "https://example.com/flour.webp",
  price: 125.5,
  originalPrice: 150,
  weight: "500g",
  gallery: ["https://example.com/front.webp", "https://example.com/back.webp"],
  family: "rice-flour",
  preparationMinutes: 10,
  servings: 2,
  recipeLabel: "One Pot Recipe",
  preparationLabel: "Preparation Time",
  shippingText: "Free shipping on orders over EUR 49",
  bestSeller: true,
  customerFavorite: true,
  newArrival: true,
  knowledge: {
    ingredients: [{ name: "Millet", image: "https://example.com/millet.webp" }],
    ingredientDeclaration: "Millet",
    nutrition: [{ label: "Energy", value: "100 kcal" }],
  },
};
test("products validate prices, images and independent home tabs", () => {
  for (const source of [
    "https://",
    "javascript:alert(1)",
    "https://user:pass@example.com",
  ])
    assert.equal(
      productInput.safeParse({
        ...input,
        knowledge: { nutritionSource: source },
      }).success,
      false,
    );
  assert.equal(
    productInput.safeParse({
      ...input,
      knowledge: {
        preparation: [{ label: "Mix", value: "Stir", image: "javascript:bad" }],
      },
    }).success,
    false,
  );
  assert.equal(
    productInput.parse({
      ...input,
      knowledge: {
        preparation: [{ label: "Mix", value: "Stir", illustration: "mix" }],
      },
    }).knowledge.preparation[0].illustration,
    "mix",
  );
  const parsed = productInput.parse(input);
  assert.deepEqual(
    productInput.parse({ ...input, knowledge: undefined }).knowledge
      .ingredients,
    [],
  );
  assert.equal(
    productInput.safeParse({
      ...input,
      knowledge: { ingredients: [{ name: "Millet", image: "javascript:bad" }] },
    }).success,
    false,
  );
  assert.equal(parsed.bestSeller, true);
  assert.equal(parsed.customerFavorite, true);
  assert.equal(parsed.newArrival, true);
  for (const invalid of [
    { servings: -1 },
    { servings: 1.5 },
    { servings: 1001 },
    { gallery: Array(7).fill("https://example.com/image.webp") },
    { preparationMinutes: -1 },
    { family: "not a slug" },
    { price: -1 },
    { originalPrice: 20 },
    { image: "javascript:alert(1)" },
    { bestSeller: "true" },
    { price: 1.123 },
  ])
    assert.equal(
      productInput.safeParse({ ...input, ...invalid }).success,
      false,
    );
});
test("admin product CRUD and public reads share persisted records without publishing inactive products", async (t) => {
  let rows = [];
  const calls = [];
  const pool = {
    execute: async (sql, params = []) => {
      calls.push({ sql, params });
      if (
        sql.startsWith("INSERT INTO products") ||
        sql.startsWith("UPDATE products")
      ) {
        const [
          name,
          slug,
          description,
          image,
          category_id,
          price,
          original_price,
          weight,
          tone,
          active,
          in_stock,
          best_seller,
          customer_favorite,
          new_arrival,
          sort_order,
          gallery,
          family,
          preparation_minutes,
          recipe_label,
          price_note,
          delivery_text,
          preparation_label,
          shipping_text,
          knowledge,
          id,
        ] = params;
        rows = [
          {
            id,
            name,
            slug,
            description,
            image,
            category_id,
            price,
            original_price,
            weight,
            tone,
            active,
            in_stock,
            best_seller,
            customer_favorite,
            new_arrival,
            sort_order,
            gallery,
            family,
            preparation_minutes,
            recipe_label,
            price_note,
            delivery_text,
            preparation_label,
            shipping_text,
            knowledge,
          },
        ];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("FROM product_reviews"))
        return [sql.includes("GROUP BY") ? [] : [{ count: 0 }]];
      if (sql.startsWith("DELETE")) {
        rows = [];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("SELECT id,name FROM category")) return [[]];
      if (sql.startsWith("SELECT id FROM products"))
        return [rows.filter((row) => row.id === params[0])];
      const visible = sql.includes("p.active=1")
        ? rows.filter((row) => row.active)
        : rows;
      if (sql.includes("COUNT(*)")) return [[{ total: visible.length }]];
      return [visible];
    },
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/admin",
    adminRouter(pool, {}, (req, res, next) =>
      req.headers.authorization ? next() : res.sendStatus(401),
    ),
  );
  app.use("/catalog/products", productRouter(pool, { publicRead: true }));
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (path, method, body) =>
    fetch(base + path, {
      method,
      headers: { Authorization: "admin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(base + "/admin/products")).status, 401);
  assert.equal(calls.length, 0);
  const created = await send("/admin/products", "POST", input);
  assert.equal(created.status, 201);
  const id = (await created.json()).data.id;
  const listing = await fetch(base + "/catalog/products?page=1&pageSize=100");
  const data = (await listing.json()).data;
  assert.equal(data.items[0].price, 125.5);
  assert.deepEqual(data.items[0].tabs, [
    "best-sellers",
    "favourites",
    "new-arrivals",
  ]);
  assert.equal(data.capabilities, undefined);
  assert.equal(data.items[0].gallery, undefined);
  const detail = (
    await (await fetch(base + "/catalog/products/new-rice-flour")).json()
  ).data;
  assert.deepEqual(detail.gallery, input.gallery);
  assert.equal(detail.knowledge.ingredients[0].name, "Millet");
  assert.equal(data.items[0].knowledge, undefined);
  assert.equal(detail.preparationMinutes, 10);
  assert.equal(detail.servings, 2);
  assert.equal(detail.knowledge.servings, 2);
  assert.equal(detail.recipeLabel, "One Pot Recipe");
  assert.equal(detail.preparationLabel, "Preparation Time");
  assert.equal(detail.shippingText, input.shippingText);
  assert.equal(detail.variants.length, 1);
  const adminData = (await (await send("/admin/products", "GET")).json()).data;
  assert.ok(
    adminData.editorSections.some((section) => section.id === "badges"),
  );
  assert.ok(
    adminData.fields
      .find((field) => field.name === "preparationMinutes")
      .hint.includes("10 MIN"),
  );
  assert.deepEqual(
    adminData.fields
      .filter((field) => field.type === "checkbox")
      .map((field) => field.label),
    ["Best Sellers", "Customer Favorites", "New Arrivals"],
  );
  assert.equal(
    (
      await send("/admin/products/" + id, "PATCH", {
        ...input,
        status: "Inactive",
        customerFavorite: false,
      })
    ).status,
    200,
  );
  assert.equal(
    (await (await fetch(base + "/catalog/products")).json()).data.total,
    0,
  );
  assert.equal((await send("/catalog/products", "POST", input)).status, 404);
  assert.equal((await send("/admin/products/" + id, "DELETE")).status, 204);
  assert.equal(rows.length, 0);
});

test("servings survives detail JSON, summary projections and blank legacy data", () => {
  assert.equal(publicProduct({ servings: "3" }).servings, 3);
  assert.equal(
    publicProduct({ knowledge: JSON.stringify({ servings: 2 }) }, true)
      .servings,
    2,
  );
  for (const servings of [undefined, null, "null", 0, -1, 1.5, 1001])
    assert.equal(publicProduct({ servings }).servings, null);
  assert.equal(productInput.parse({ ...input, servings: "" }).servings, null);
});

test("product FAQs validate, preserve legacy knowledge and serialize with each product", () => {
  const faqs = [
    {
      label: "How should I store this product?",
      value: "Follow the instructions on this pack.",
    },
  ];
  const parsed = productInput.parse({
    ...input,
    knowledge: { faqIntroduction: "Pack guidance", faqs },
  });
  assert.deepEqual(parsed.knowledge.faqs, faqs);
  assert.equal(parsed.knowledge.faqIntroduction, "Pack guidance");
  assert.deepEqual(productInput.parse(input).knowledge.faqs, []);
  for (const bad of [
    { faqs: [{ label: "", value: "Answer" }] },
    { faqs: [{ label: "Question", value: "" }] },
    { faqs: Array(21).fill(faqs[0]) },
    { faqIntroduction: "x".repeat(501) },
  ])
    assert.equal(
      productInput.safeParse({ ...input, knowledge: bad }).success,
      false,
    );
  assert.deepEqual(
    publicProduct(
      { id: "one", price: 100, knowledge: JSON.stringify(parsed.knowledge) },
      true,
    ).knowledge.faqs,
    faqs,
  );
  assert.deepEqual(
    publicProduct({ id: "two", price: 100, knowledge: "{}" }, true).knowledge,
    {},
  );
});
