import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction } from "../db.js";
import { parse, text, ok, fail } from "../http.js";

// Current catalogue: prices are resolved on the server, never from the browser.
const catalogue = {
  "samba-rava": { name: "Samba Rava", price: 199 },
  "murukku-mix": { name: "Murukku Mix", price: 119 },
  "rice-flour": { name: "Rice Flour", price: 111 },
  "idiyappam-flour": { name: "Idiyappam Flour", price: 126 },
};
const inputSchema = z.object({
  requestId: z.string().uuid(),
  items: z.array(z.object({ productId: text(100), quantity: z.number().int().min(1).max(99) }).strict()).min(1).max(4),
  delivery: z.object({
    name: text(100), email: z.string().trim().email().max(254),
    phone: text(30), address: text(250), city: text(100), region: text(100),
    postalCode: text(100), country: text(100),
  }).strict(),
}).strict();

export function orderRouter(pool) {
  const router = Router();
  router.post("/", async (req, res) => {
    const input = parse(inputSchema, req.body);
    const ids = new Set();
    const items = input.items.map(item => {
      const product = Object.hasOwn(catalogue, item.productId) ? catalogue[item.productId] : null;
      if (!product || ids.has(item.productId)) fail(422, "INVALID_ITEMS", "Choose valid, unique products for this order.");
      ids.add(item.productId);
      return { productId: item.productId, name: product.name, quantity: item.quantity, unitPrice: product.price, lineTotal: product.price * item.quantity };
    });
    const total = items.reduce((sum, item) => sum + item.lineTotal, 0);
    const number = `ESSRA-${input.requestId}`;
    const order = await transaction(pool, async connection => {
      // Serialize retries for this customer so double clicks cannot create duplicate orders.
      await connection.execute("SELECT id FROM users WHERE id=? FOR UPDATE", [req.user.id]);
      const [existing] = await connection.execute("SELECT id,order_number FROM account_orders WHERE order_number=? AND user_id=?", [number, req.user.id]);
      if (existing.length) return { id: existing[0].id, number: existing[0].order_number };
      const id = randomUUID();
      await connection.execute(
        "INSERT INTO account_orders(id,user_id,order_number,status,currency,total,subtotal,payment_status,payment_method,shipping_address,items) VALUES(?,?,?,'pending','INR',?,?,'unpaid','cash_on_delivery',?,?)",
        [id, req.user.id, number, total, total, JSON.stringify({ ...input.delivery, recipient: input.delivery.name, line1: input.delivery.address }), JSON.stringify(items)],
      );
      for (const item of items) await connection.execute(
        "INSERT INTO account_order_items(id,order_id,product_id,product_name,quantity,unit_price) VALUES(?,?,?,?,?,?)",
        [randomUUID(), id, item.productId, item.name, item.quantity, item.unitPrice],
      );
      return { id, number };
    });
    return ok(res, { ...order, status: "pending", paymentStatus: "unpaid" }, 201);
  });
  return router;
}
