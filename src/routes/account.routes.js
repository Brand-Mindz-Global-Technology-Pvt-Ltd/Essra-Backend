import { customerCode, customerTypeForSource } from '../customerRegistration.js';
import { publicOrderNumber } from '../orderNumber.js';
import { customerPurchases, purchaseLimitations } from '../customerPurchases.js';
import { customerReviewsRouter } from './review.routes.js';
import { orderChannelDetails } from '../orderChannel.js';
import { mobileChangeRouter } from './mobileChange.routes.js';
import { lockCheckoutSession } from '../customerSession.js';
import { normalizedOrFail, validateAddress } from '../customerValidation.js';
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, text, ok, fail } from "../http.js";
import { transaction } from "../db.js";
import { orderRouter } from "./order.routes.js";
import { customerPaymentRouter } from './payment.routes.js';

const phone = text(30).refine(value => /^\+?[\d ().-]+$/.test(value) && value.replace(/\D/g, "").length >= 7 && value.replace(/\D/g, "").length <= 15, "Enter a valid phone number.");
const addressSchema = z.object({ label: text(40), recipient: text(100), phone, line1: text(200), line2: z.string().trim().max(200).default(""), city: text(100), region: text(100), postalCode: z.string().trim().max(20).default(""), country: text(100), isDefault: z.boolean().default(false), addressType:z.enum(["Billing","Shipping"]).nullable().optional(), landmark:z.string().trim().max(150).default("") }).strict();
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

export function accountRouter(pool, authenticate, config={}, sms) {
  const router = Router();
  router.use(authenticate);
  router.use('/products/:productId/reviews',customerReviewsRouter(pool));
  router.get('/enquiries', async (req, res) => {
    const input = parse(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(20) }).strict(), req.query);
    const [[count]] = await pool.execute('SELECT COUNT(*) total FROM contact_enquiries WHERE customer_id=?', [req.user.id]);
    const [items] = await pool.execute(
      `SELECT enquiry_number enquiryNumber,category,order_reference orderId,status,IF(resolution_action='Voucher',NULL,resolution_action) action,created_at receivedAt,updated_at updatedAt
       FROM contact_enquiries WHERE customer_id=? ORDER BY created_at DESC,id DESC LIMIT ${input.pageSize} OFFSET ${(input.page-1)*input.pageSize}`,
      [req.user.id],
    );
    return ok(res, { items, total: Number(count.total), page: input.page, pageSize: input.pageSize });
  });
  router.get('/enquiries/:number', async (req, res) => {
    const number = parse(z.string().regex(/^\d{5}$/), req.params.number);
    const [[row]] = await pool.execute(
      `SELECT enquiry_number enquiryNumber,category,department_name subject,order_reference orderId,message,status,IF(resolution_action='Voucher',NULL,resolution_action) action,created_at receivedAt,updated_at updatedAt
       FROM contact_enquiries WHERE customer_id=? AND enquiry_number=?`,
      [req.user.id, number],
    );
    if (!row) fail(404, 'NOT_FOUND', 'Enquiry not found.');
    const [events] = await pool.execute(
      `SELECT previous_status previousStatus,next_status status,created_at createdAt
       FROM contact_enquiry_events WHERE enquiry_id=(SELECT id FROM contact_enquiries WHERE customer_id=? AND enquiry_number=?) ORDER BY created_at,id`,
      [req.user.id, number],
    );
    return ok(res, { ...row, events });
  });
  router.use("/mobile", mobileChangeRouter(pool,config,sms));
  router.use("/orders", orderRouter(pool, config));
  router.use('/payments', customerPaymentRouter(pool, config));
  router.get('/saved-recipes', async (req, res) => {
    const [rows] = await pool.execute(
      `SELECT p.id,p.slug,p.title,c.name category,p.description,p.image,p.hero_alt alt,
              p.minutes,p.servings,p.difficulty,s.saved_at
       FROM user_saved_recipes s
       JOIN recipe_posts p ON p.id=s.recipe_id
       JOIN recipe_categories c ON c.id=p.category_id
       WHERE s.user_id=? AND p.status='Published' AND p.published_at<=UTC_TIMESTAMP()
       ORDER BY s.saved_at DESC,p.id DESC`,
      [req.user.id],
    );
    return ok(res, { items: rows.map((row) => ({
      id: row.id, slug: row.slug, title: row.title, category: row.category,
      description: row.description, image: row.image, alt: row.alt,
      minutes: Number(row.minutes), servings: Number(row.servings),
      difficulty: row.difficulty, savedAt: row.saved_at,
    })) });
  });
  router.put('/saved-recipes/:recipeId', async (req, res) => {
    const recipeId = parse(idSchema, req.params.recipeId);
    await transaction(pool, async (connection) => {
      await lockCheckoutSession(connection, req.user, req.get('X-CSRF-Token'));
      const [recipes] = await connection.execute(
        "SELECT id FROM recipe_posts WHERE id=? AND status='Published' AND published_at<=UTC_TIMESTAMP()",
        [recipeId],
      );
      if (!recipes.length) fail(404, 'NOT_FOUND', 'Recipe not found.');
      await connection.execute(
        'INSERT IGNORE INTO user_saved_recipes(user_id,recipe_id) VALUES(?,?)',
        [req.user.id, recipeId],
      );
    });
    return ok(res, { saved: true });
  });
  router.delete('/saved-recipes/:recipeId', async (req, res) => {
    const recipeId = parse(idSchema, req.params.recipeId);
    await transaction(pool, async (connection) => {
      await lockCheckoutSession(connection, req.user, req.get('X-CSRF-Token'));
      await connection.execute(
        'DELETE FROM user_saved_recipes WHERE user_id=? AND recipe_id=?',
        [req.user.id, recipeId],
      );
    });
    return res.status(204).end();
  });
  router.get("/", async (req, res) => {
    const [[users], [addresses]] = await Promise.all([
      pool.execute("SELECT id,customer_number,name,username,email,phone,registration_source,customer_type,active,created_at,avatar_data,avatar_mime FROM users WHERE id=?", [req.user.id]),
      pool.execute("SELECT * FROM user_addresses WHERE user_id=? ORDER BY is_default DESC,created_at,id", [req.user.id]),
    ]);
    const user = users[0];
    if (!user) fail(404, "NOT_FOUND", "Account not found.");
    return ok(res, { user: { id: user.id, customerCode:customerCode(user.customer_number),registrationSource:user.registration_source||null,customerType:customerTypeForSource(user.registration_source,user.customer_type),status:user.active?'Active':'Inactive', name: user.name, username: user.username, email: user.email, phone: user.phone, createdAt: user.created_at, avatar: user.avatar_data && user.avatar_mime === "image/jpeg" ? `data:image/jpeg;base64,${user.avatar_data.toString("base64")}` : null }, addresses: addresses.map(publicAddress) });
  });
  router.get('/summary', async (req,res) => {
    const summary=(await customerPurchases(pool,[req.user.id])).get(req.user.id);
    return ok(res,{customerId:req.user.id,...summary,limitations:purchaseLimitations});
  });
  router.patch("/", async (req, res) => {
    const input = parse(z.object({ name: text(100), phone:z.string().max(30).optional() }).strict(), req.body);
    await transaction(pool,async connection=>{
      await lockCheckoutSession(connection,req.user,req.get('X-CSRF-Token'));
      const [[current]]=await connection.execute('SELECT phone FROM users WHERE id=?',[req.user.id]);
      if(input.phone && normalizedOrFail(input.phone).number!==current.phone)fail(422,'MOBILE_VERIFICATION_REQUIRED','Use Change Mobile Number to verify a new number.');
      await connection.execute("UPDATE users SET name=?,updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",[input.name,req.user.id]);
    });
    return ok(res, { saved: true });
  });
  router.put("/avatar", async (req, res) => {
    const input = parse(z.object({ image: z.string().max(90000) }).strict(), req.body);
    const bytes = decodeAvatar(input.image);
    await transaction(pool,async c=>{await lockCheckoutSession(c,req.user,req.get('X-CSRF-Token'));await c.execute("UPDATE users SET avatar_data=?,avatar_mime='image/jpeg' WHERE id=?",[bytes,req.user.id]);});
    return ok(res, { saved: true });
  });
  router.delete("/avatar", async (req, res) => {
    await transaction(pool,async c=>{await lockCheckoutSession(c,req.user,req.get('X-CSRF-Token'));await c.execute("UPDATE users SET avatar_data=NULL,avatar_mime=NULL WHERE id=?",[req.user.id]);});
    return res.status(204).end();
  });
  async function saveAddress(req, res, editing) {
    const input = validateAddress(parse(addressSchema, req.body));
    const id = editing ? parse(idSchema, req.params.id) : randomUUID();
    await transaction(pool, async connection => {
      await lockCheckoutSession(connection,req.user,req.get('X-CSRF-Token'));
      const [addresses] = await connection.execute("SELECT id,is_default,address_type FROM user_addresses WHERE user_id=?", [req.user.id]);
      if (editing && !addresses.some(address => address.id === id)) fail(404, "NOT_FOUND", "Address not found.");
      if (!editing && addresses.length >= 10) fail(409, "ADDRESS_LIMIT", "You can save up to 10 addresses.");
      const oldAddress=addresses.find(address=>address.id===id);
      const type=input.addressType===undefined?(editing?oldAddress?.address_type??null:'Shipping'):input.addressType;
      if(!editing&&type===null)fail(422,'ADDRESS_TYPE_REQUIRED','Choose Billing or Shipping.');
      const sameType=addresses.filter(address=>(address.address_type??null)===type);
      const isDefault = input.isDefault || sameType.length === 0 || Boolean(oldAddress?.is_default&&(oldAddress.address_type??null)===type);
      if (isDefault) await connection.execute("UPDATE user_addresses SET is_default=FALSE WHERE user_id=? AND address_type<=>?", [req.user.id,type]);
      const values = [input.label,input.recipient,input.phone,input.line1,input.line2,input.city,input.region,input.postalCode,input.country,isDefault,type,input.landmark];
      if (editing) await connection.execute("UPDATE user_addresses SET label=?,recipient=?,phone=?,line1=?,line2=?,city=?,region=?,postal_code=?,country=?,is_default=?,address_type=?,landmark=? WHERE id=? AND user_id=?", [...values,id,req.user.id]);
      else await connection.execute("INSERT INTO user_addresses(label,recipient,phone,line1,line2,city,region,postal_code,country,is_default,address_type,landmark,id,user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [...values,id,req.user.id]);
      for(const purpose of [null,'Billing','Shipping']) {
        const [group]=await connection.execute('SELECT id,is_default FROM user_addresses WHERE user_id=? AND address_type<=>? ORDER BY created_at,id',[req.user.id,purpose]);
        if(group.length&&!group.some(a=>a.is_default))await connection.execute('UPDATE user_addresses SET is_default=TRUE WHERE id=?',[group[0].id]);
      }
      await connection.execute("UPDATE users SET updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",[req.user.id]);
    });
    return ok(res, { id }, editing ? 200 : 201);
  }
  router.post("/addresses", (req,res) => saveAddress(req,res,false));
  router.patch("/addresses/:id", (req,res) => saveAddress(req,res,true));
  router.delete("/addresses/:id", async (req,res) => {
    const id = parse(idSchema,req.params.id);
    await transaction(pool, async connection => {
      await lockCheckoutSession(connection,req.user,req.get('X-CSRF-Token'));
      const [result] = await connection.execute("DELETE FROM user_addresses WHERE id=? AND user_id=?", [id,req.user.id]);
      if (!result.affectedRows) fail(404,"NOT_FOUND","Address not found.");
      const [remaining] = await connection.execute("SELECT id,is_default,address_type FROM user_addresses WHERE user_id=? ORDER BY created_at,id", [req.user.id]);
      for(const type of [null,'Billing','Shipping']) { const group=remaining.filter(address=>(address.address_type??null)===type); if(group.length&&!group.some(address=>address.is_default))await connection.execute("UPDATE user_addresses SET is_default=TRUE WHERE id=? AND user_id=?",[group[0].id,req.user.id]); }
      await connection.execute("UPDATE users SET updated_by=NULL,customer_revision=customer_revision+1 WHERE id=?",[req.user.id]);
    });
    return res.status(204).end();
  });
  router.post('/orders/:id/issues',async(req,res)=>{
    const orderId=parse(idSchema,req.params.id);
    const input=parse(z.object({requestId:z.string().uuid(),itemId:z.string().uuid(),issueType:z.enum(['Quality','Damaged packaging','Wrong product','Other']),description:text(3000).min(10)}).strict(),req.body);
    const report=await transaction(pool,async c=>{
      await lockCheckoutSession(c,req.user,req.get('X-CSRF-Token'));
      const [orders]=await c.execute("SELECT id FROM account_orders WHERE id=? AND user_id=? AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox'",[orderId,req.user.id]);
      if(!orders.length)fail(404,'NOT_FOUND','Order not found.');
      const [items]=await c.execute('SELECT id FROM account_order_items WHERE id=? AND order_id=?',[input.itemId,orderId]);
      if(!items.length)fail(422,'INVALID_ITEM','Select a product from this order.');
      const [old]=await c.execute('SELECT id,order_id,item_id,issue_type,description FROM customer_product_issues WHERE user_id=? AND request_id=?',[req.user.id,input.requestId]);
      if(old.length){const row=old[0];if(row.order_id!==orderId||row.item_id!==input.itemId||row.issue_type!==input.issueType||row.description!==input.description)fail(409,'REQUEST_CONFLICT','This request reference has already been used.');return {id:row.id};}
      const [[count]]=await c.execute('SELECT COUNT(*) total FROM customer_product_issues WHERE user_id=? AND created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR)',[req.user.id]);
      if(count.total>=5)fail(429,'REPORT_LIMIT','Too many reports. Please try again later.');
      const [duplicate]=await c.execute('SELECT id FROM customer_product_issues WHERE user_id=? AND item_id=? AND issue_type=? AND description=?',[req.user.id,input.itemId,input.issueType,input.description]);
      if(duplicate.length)return duplicate[0];
      const id=randomUUID();await c.execute('INSERT INTO customer_product_issues(id,user_id,order_id,item_id,request_id,issue_type,description) VALUES(?,?,?,?,?,?,?)',[id,req.user.id,orderId,input.itemId,input.requestId,input.issueType,input.description]);return {id};
    });return ok(res,{reference:report.id,message:'Report received for manual support review. No return, replacement or refund has been approved.'},201);
  });
  router.get("/orders", async (req,res) => {
    const {page,status} = parse(z.object({page:z.coerce.number().int().min(1).max(100000).default(1),status:z.enum(["all","active","pending","confirmed","processing","shipped","in_transit","delivered","cancelled","return_requested","returned"]).default("all")}).strict(),req.query);
    const pageSize = 10, offset = (page-1)*pageSize;
    const statusClause = status === "all" ? "" : status === "active" ? " AND fulfillment_status NOT IN ('cancelled','returned')" : " AND fulfillment_status=?";
    const params = status === "all" ? [req.user.id] : status === "active" ? [req.user.id] : [req.user.id,status];
    const filters = "user_id=? AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid'";
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM account_orders WHERE ${filters}${statusClause}`,params);
    const [rows] = await pool.query(`SELECT id,order_channel,order_number,public_order_number,status,fulfillment_status,coupon_code,discount_amount,subtotal,payment_status,payment_method,payment_environment,tracking_number,shipping_provider,shipped_at,delivered_at,currency,total,items,created_at FROM account_orders WHERE ${filters}${statusClause} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,[...params,pageSize,offset]);
    const [lineItems] = rows.length ? await pool.query("SELECT id,order_id,product_name,quantity,unit_price,line_total FROM account_order_items WHERE order_id IN (?) ORDER BY id",[rows.map(row=>row.id)]) : [[]];
    return ok(res,{items:rows.map(row=>({id:row.id,number:publicOrderNumber(row.public_order_number,row.order_number),couponCode:row.coupon_code||null,...orderChannelDetails(row.order_channel),status:row.status,fulfillmentStatus:row.fulfillment_status,paymentStatus:row.payment_status,paymentMethod:row.payment_method,paymentEnvironment:row.payment_environment,testPayment:row.payment_environment==='sandbox',invoiceNumber:row.payment_environment==='sandbox'?null:`INV-${row.order_number}`,trackingNumber:row.tracking_number,shippingProvider:row.shipping_provider,shippedAt:row.shipped_at,deliveredAt:row.delivered_at,currency:row.currency,total:row.total,items:lineItems.some(item=>item.order_id===row.id)?lineItems.filter(item=>item.order_id===row.id).map(item=>({id:item.id,name:item.product_name,quantity:item.quantity,unitPrice:item.unit_price,lineTotal:item.line_total})):typeof row.items==='string'?JSON.parse(row.items):row.items,createdAt:row.created_at})),total:Number(count.total),page,pageSize});
  });
  router.get("/orders/:id", async (req,res) => {
    const id = parse(idSchema,req.params.id);
    const [rows] = await pool.execute("SELECT id,order_channel,order_number,public_order_number,status,fulfillment_status,currency,total,subtotal,shipping_amount,tax_amount,discount_amount,coupon_code,payment_status,payment_method,payment_environment,shipping_address,billing_address,tracking_number,shipping_provider,shipped_at,delivered_at,created_at,updated_at,items FROM account_orders WHERE id=? AND user_id=? AND LOWER(status)<>'test' AND COALESCE(payment_environment,'production')<>'sandbox' AND LOWER(COALESCE(payment_status,''))<>'test_paid'",[id,req.user.id]);
    const row = rows[0];
    if(!row) fail(404,"NOT_FOUND","Order not found.");
    const [items] = await pool.execute("SELECT id,product_id,product_name,sku,quantity,unit_price,line_total FROM account_order_items WHERE order_id=? ORDER BY id",[id]);
    const [fulfillmentEvents] = await pool.execute("SELECT id,previous_status previousStatus,fulfillment_status status,tracking_number trackingNumber,shipping_provider shippingProvider,note,created_at createdAt FROM account_order_fulfillment_events WHERE order_id=? ORDER BY created_at,id",[id]);
    const legacyItems = typeof row.items === "string" ? JSON.parse(row.items) : row.items;
    return ok(res,{
      id:row.id,number:publicOrderNumber(row.public_order_number,row.order_number),couponCode:row.coupon_code||null,...orderChannelDetails(row.order_channel),invoiceNumber:['sandbox','unknown'].includes(row.payment_environment)?null:`INV-${row.order_number}`,invoiceAvailable:!/^test$/i.test(row.status)&&!['sandbox','unknown'].includes(row.payment_environment),paymentEnvironment:row.payment_environment,testPayment:row.payment_environment==='sandbox',customer:req.user.name,email:req.user.email,status:row.status,currency:row.currency,total:row.total,
      subtotal:row.subtotal,shipping:row.shipping_amount,tax:row.tax_amount,discount:row.discount_amount,
      paymentStatus:row.payment_status,paymentMethod:row.payment_method,
      shippingAddress:typeof row.shipping_address === "string"?JSON.parse(row.shipping_address):row.shipping_address,
      billingAddress:typeof row.billing_address === "string"?JSON.parse(row.billing_address):row.billing_address,
      billingSameAsShipping:!row.billing_address,
      fulfillmentStatus:row.fulfillment_status,fulfillmentEvents,
      trackingNumber:row.tracking_number,shippingProvider:row.shipping_provider,shippedAt:row.shipped_at,deliveredAt:row.delivered_at,
      createdAt:row.created_at,updatedAt:row.updated_at,
      items:items.length?items.map(item=>({id:item.id,productId:item.product_id,name:item.product_name,sku:item.sku,quantity:item.quantity,unitPrice:item.unit_price,lineTotal:item.line_total})):Array.isArray(legacyItems)?legacyItems:[],
    });
  });
  return router;
}
