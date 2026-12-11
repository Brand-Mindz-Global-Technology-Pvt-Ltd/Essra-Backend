import { orderChannelDetails } from '../orderChannel.js';
import { normalizedOrFail } from '../customerValidation.js';
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, text, ok, fail } from "../http.js";
import { transaction } from "../db.js";
import { orderRouter } from "./order.routes.js";

const phone = text(30).refine(value => /^\+?[\d ().-]+$/.test(value) && value.replace(/\D/g, "").length >= 7 && value.replace(/\D/g, "").length <= 15, "Enter a valid phone number.");
const addressSchema = z.object({ label: text(40), recipient: text(100), phone, line1: text(200), line2: z.string().trim().max(200).default(""), city: text(100), region: text(100), postalCode: text(20), country: text(100), isDefault: z.boolean().default(false) }).strict();
const idSchema = z.string().uuid();

function publicAddress(row) {
  return { id: row.id, label: row.label, recipient: row.recipient, phone: row.phone, line1: row.line1, line2: row.line2, city: row.city, region: row.region, postalCode: row.postal_code, country: row.country, isDefault: Boolean(row.is_default), addressType:row.address_type||null,landmark:row.landmark||'' };
}

// Only raster JPEG uploads are accepted. Check structure and dimensions before storing.
export function decodeAvatar(value) {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) fail(422, "INVALID_IMAGE", "Choose a JPEG, PNG or WebP photo using the image picker.");
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length > 65536 || bytes.length < 16 || bytes.toString("base64") !== match[1] || bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) fail(422, "INVALID_IMAGE", "The profile photo is invalid or too large.");
  let offset = 2, dimensions = false, scan = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 255) break;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 218) { scan = true; break; }
    if (marker === 217) break;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if ([192,193,194].includes(marker) && length >= 8) {
      const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5);
      dimensions = width > 0 && height > 0 && width <= 1024 && height <= 1024;
    }
    offset += length;
  }
  if (!dimensions || !scan) fail(422, "INVALID_IMAGE", "The profile photo is not a supported JPEG image.");
  return bytes;
}

export function accountRouter(pool, authenticate) {
  const router = Router();
  router.use(authenticate);
  router.use("/orders", orderRouter(pool));
  router.get("/", async (req, res) => {
    const [[users], [addresses]] = await Promise.all([
      pool.execute("SELECT id,name,username,email,phone,created_at,avatar_data,avatar_mime FROM users WHERE id=?", [req.user.id]),
      pool.execute("SELECT * FROM user_addresses WHERE user_id=? ORDER BY is_default DESC,created_at,id", [req.user.id]),
    ]);
    const user = users[0];
    if (!user) fail(404, "NOT_FOUND", "Account not found.");
    return ok(res, { user: { id: user.id, name: user.name, username: user.username, email: user.email, phone: user.phone, createdAt: user.created_at, avatar: user.avatar_data && user.avatar_mime === "image/jpeg" ? `data:image/jpeg;base64,${user.avatar_data.toString("base64")}` : null }, addresses: addresses.map(publicAddress) });
  });
  router.patch("/", async (req, res) => {
    const input = parse(z.object({ name: text(100), phone }).strict(), req.body);
    const normalized=normalizedOrFail(input.phone);
    await pool.execute("UPDATE users SET name=?,phone=?,phone_e164=?,phone_country=?,updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?", [input.name, normalized.number, normalized.number, normalized.country, req.user.id]);
    return ok(res, { saved: true });
  });
  router.put("/avatar", async (req, res) => {
    const input = parse(z.object({ image: z.string().max(90000) }).strict(), req.body);
    const bytes = decodeAvatar(input.image);
    await pool.execute("UPDATE users SET avatar_data=?,avatar_mime='image/jpeg' WHERE id=?", [bytes, req.user.id]);
    return ok(res, { saved: true });
  });
  router.delete("/avatar", async (req, res) => {
    await pool.execute("UPDATE users SET avatar_data=NULL,avatar_mime=NULL WHERE id=?", [req.user.id]);
    return res.status(204).end();
  });
  async function saveAddress(req, res, editing) {
    const input = parse(addressSchema, req.body);
    const id = editing ? parse(idSchema, req.params.id) : randomUUID();
    await transaction(pool, async connection => {
      await connection.execute("SELECT id FROM users WHERE id=? FOR UPDATE", [req.user.id]);
      const [addresses] = await connection.execute("SELECT id,is_default,address_type FROM user_addresses WHERE user_id=?", [req.user.id]);
      if (editing && !addresses.some(address => address.id === id)) fail(404, "NOT_FOUND", "Address not found.");
      if (!editing && addresses.length >= 10) fail(409, "ADDRESS_LIMIT", "You can save up to 10 addresses.");
      const type=editing?addresses.find(address=>address.id===id)?.address_type??null:'Shipping';
      const sameType=addresses.filter(address=>(address.address_type??null)===type);
      const isDefault = input.isDefault || sameType.length === 0 || Boolean(addresses.find(address => address.id === id)?.is_default);
      if (isDefault) await connection.execute("UPDATE user_addresses SET is_default=FALSE WHERE user_id=? AND address_type<=>?", [req.user.id,type]);
      const values = [input.label,input.recipient,input.phone,input.line1,input.line2,input.city,input.region,input.postalCode,input.country,isDefault];
      if (editing) await connection.execute("UPDATE user_addresses SET label=?,recipient=?,phone=?,line1=?,line2=?,city=?,region=?,postal_code=?,country=?,is_default=? WHERE id=? AND user_id=?", [...values,id,req.user.id]);
      else await connection.execute("INSERT INTO user_addresses(label,recipient,phone,line1,line2,city,region,postal_code,country,is_default,id,user_id,address_type) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", [...values,id,req.user.id,type]);
      await connection.execute("UPDATE users SET updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",[req.user.id]);
    });
    return ok(res, { id }, editing ? 200 : 201);
  }
  router.post("/addresses", (req,res) => saveAddress(req,res,false));
  router.patch("/addresses/:id", (req,res) => saveAddress(req,res,true));
  router.delete("/addresses/:id", async (req,res) => {
    const id = parse(idSchema,req.params.id);
    await transaction(pool, async connection => {
      await connection.execute("SELECT id FROM users WHERE id=? FOR UPDATE", [req.user.id]);
      const [result] = await connection.execute("DELETE FROM user_addresses WHERE id=? AND user_id=?", [id,req.user.id]);
      if (!result.affectedRows) fail(404,"NOT_FOUND","Address not found.");
      const [remaining] = await connection.execute("SELECT id,is_default,address_type FROM user_addresses WHERE user_id=? ORDER BY created_at,id", [req.user.id]);
      for(const type of [null,'Billing','Shipping']) { const group=remaining.filter(address=>(address.address_type??null)===type); if(group.length&&!group.some(address=>address.is_default))await connection.execute("UPDATE user_addresses SET is_default=TRUE WHERE id=? AND user_id=?",[group[0].id,req.user.id]); }
      await connection.execute("UPDATE users SET updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",[req.user.id]);
    });
    return res.status(204).end();
  });
  router.get("/orders", async (req,res) => {
    const {page} = parse(z.object({page:z.coerce.number().int().min(1).max(100000).default(1)}).strict(),req.query);
    const pageSize = 10, offset = (page-1)*pageSize;
    const [[count]] = await pool.execute("SELECT COUNT(*) total FROM account_orders WHERE user_id=?",[req.user.id]);
    const [rows] = await pool.query("SELECT id,order_channel,order_number,status,currency,total,items,created_at FROM account_orders WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?",[req.user.id,pageSize,offset]);
    const [lineItems] = rows.length ? await pool.query("SELECT id,order_id,product_name,quantity,unit_price,line_total FROM account_order_items WHERE order_id IN (?) ORDER BY id",[rows.map(row=>row.id)]) : [[]];
    return ok(res,{items:rows.map(row=>({id:row.id,number:row.order_number,...orderChannelDetails(row.order_channel),status:row.status,currency:row.currency,total:row.total,items:lineItems.some(item=>item.order_id===row.id)?lineItems.filter(item=>item.order_id===row.id).map(item=>({id:item.id,name:item.product_name,quantity:item.quantity,unitPrice:item.unit_price,lineTotal:item.line_total})):typeof row.items==='string'?JSON.parse(row.items):row.items,createdAt:row.created_at})),total:Number(count.total),page,pageSize});
  });
  router.get("/orders/:id", async (req,res) => {
    const id = parse(idSchema,req.params.id);
    const [rows] = await pool.execute("SELECT id,order_channel,order_number,status,currency,total,subtotal,shipping_amount,tax_amount,discount_amount,payment_status,payment_method,shipping_address,tracking_number,shipped_at,delivered_at,created_at,updated_at,items FROM account_orders WHERE id=? AND user_id=?",[id,req.user.id]);
    const row = rows[0];
    if(!row) fail(404,"NOT_FOUND","Order not found.");
    const [items] = await pool.execute("SELECT id,product_id,product_name,sku,quantity,unit_price,line_total FROM account_order_items WHERE order_id=? ORDER BY id",[id]);
    const legacyItems = typeof row.items === "string" ? JSON.parse(row.items) : row.items;
    return ok(res,{
      id:row.id,number:row.order_number,...orderChannelDetails(row.order_channel),invoiceNumber:`INV-${row.order_number}`,customer:req.user.name,email:req.user.email,status:row.status,currency:row.currency,total:row.total,
      subtotal:row.subtotal,shipping:row.shipping_amount,tax:row.tax_amount,discount:row.discount_amount,
      paymentStatus:row.payment_status,paymentMethod:row.payment_method,
      shippingAddress:typeof row.shipping_address === "string"?JSON.parse(row.shipping_address):row.shipping_address,
      trackingNumber:row.tracking_number,shippedAt:row.shipped_at,deliveredAt:row.delivered_at,
      createdAt:row.created_at,updatedAt:row.updated_at,
      items:items.length?items.map(item=>({id:item.id,productId:item.product_id,name:item.product_name,sku:item.sku,quantity:item.quantity,unitPrice:item.unit_price,lineTotal:item.line_total})):Array.isArray(legacyItems)?legacyItems:[],
    });
  });
  return router;
}
