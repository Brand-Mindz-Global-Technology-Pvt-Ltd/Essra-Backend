import { couponCodeInput, couponQuote } from '../coupons.js';
import { rateLimit } from 'express-rate-limit';
import { orderChannelFor, orderChannelDetails } from '../orderChannel.js';
import { validateAddress } from '../customerValidation.js';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction } from '../db.js';
import { lockCheckoutSession } from '../customerSession.js';
import { parse,text,ok,fail } from '../http.js';
import { cashfreeCustomerPaymentsAvailableFor } from '../config.js';
import { publicOrderNumber } from '../orderNumber.js';
const inputSchema=z.object({
 couponCode:z.preprocess(value=>value===''?undefined:value,couponCodeInput.optional()),
 paymentMethod:z.literal('cashfree').default('cashfree'),
 requestId:z.string().uuid(),expectedTotal:z.number().nonnegative().max(100000000).optional(),
 items:z.array(z.object({productId:text(100),quantity:z.number().int().min(1).max(99)}).strict()).min(1).max(100),
 delivery:z.object({name:text(100),email:z.string().trim().email().max(254),phone:text(30),address:text(250),city:text(100),region:text(100),postalCode:z.string().trim().max(20),country:text(100)}).strict(),
 billingSameAsShipping:z.boolean().default(true),
 billingAddress:z.object({name:text(100),email:z.string().trim().email().max(254),phone:text(30),address:text(250),city:text(100),region:text(100),postalCode:z.string().trim().max(20),country:text(100)}).strict().optional(),
}).strict();
async function pricedCart(connection,inputItems){
 const ids=inputItems.map(item=>item.productId);
 if(new Set(ids).size!==ids.length)fail(422,'INVALID_ITEMS','Choose unique products for this order.');
   const [rows]=await connection.execute(`SELECT p.id,p.name,p.price,p.active,p.in_stock,c.active category_active FROM products p LEFT JOIN category c ON c.id=p.category_id WHERE p.id IN (${ids.map(()=>'?').join(',')}) ORDER BY p.id FOR UPDATE`,ids);
   const items=inputItems.map(item=>{
    const product=rows.find(row=>row.id===item.productId);
    if(!product||!product.active||!product.in_stock||product.category_active===0)fail(409,'PRODUCT_UNAVAILABLE','One or more products are no longer available. Refresh your cart.');
    const unitCents=Math.round(Number(product.price)*100);
    if(!Number.isSafeInteger(unitCents)||unitCents<0)fail(409,'PRODUCT_UNAVAILABLE','A product price could not be confirmed.');
    return {productId:item.productId,name:product.name,quantity:item.quantity,unitPrice:unitCents/100,lineTotal:unitCents*item.quantity/100};
   });
 const cents=items.reduce((sum,item)=>sum+Math.round(item.lineTotal*100),0);
 if(!Number.isSafeInteger(cents)||cents>10000000000)fail(422,'ORDER_LIMIT','This order exceeds the supported amount.');
 return items;
}
export function orderRouter(pool, config={}){
 const router=Router();
 const quoteLimiter=rateLimit({windowMs:60000,limit:30,standardHeaders:'draft-8',legacyHeaders:false,keyGenerator:req=>req.user.id});
 router.post('/quote',quoteLimiter,async(req,res)=>{
  const input=parse(inputSchema.pick({items:true,couponCode:true}).strict(),req.body);
  const quote=await transaction(pool,async c=>{
   await lockCheckoutSession(c,req.user,req.get('X-CSRF-Token'));
   const items=await pricedCart(c,input.items);
   return couponQuote(c,input.couponCode,req.user.id,items);
  });
  const {couponId,...publicQuote}=quote;
  return ok(res,{...publicQuote,currency:'INR'});
 });
 router.post('/',async(req,res)=>{
  const input=parse(inputSchema,req.body);
  if(!cashfreeCustomerPaymentsAvailableFor(config,req.user))fail(503,'ONLINE_PAYMENT_UNAVAILABLE','Online payment is currently unavailable for this account. Please try again later.');
  const address=validateAddress({phone:input.delivery.phone,line1:input.delivery.address,country:input.delivery.country,postalCode:input.delivery.postalCode});
  input.delivery={...input.delivery,phone:address.phone,country:address.country,postalCode:address.postalCode};
  let billingAddress=null;
  if(!input.billingSameAsShipping){
   if(!input.billingAddress)fail(422,'INVALID_BILLING_ADDRESS','Enter a billing address or choose to use the shipping address.');
   const billing=validateAddress({phone:input.billingAddress.phone,line1:input.billingAddress.address,country:input.billingAddress.country,postalCode:input.billingAddress.postalCode});
   input.billingAddress={...input.billingAddress,phone:billing.phone,country:billing.country,postalCode:billing.postalCode};
   billingAddress={...input.billingAddress,recipient:input.billingAddress.name,line1:input.billingAddress.address};
  }
  const ids=input.items.map(item=>item.productId);
  if(new Set(ids).size!==ids.length)fail(422,'INVALID_ITEMS','Choose unique products for this order.');
  const number=`ESSRA-${input.requestId}`;
  const order=await transaction(pool,async connection=>{
   // Validate again after locking: middleware authentication can now be stale.
   await lockCheckoutSession(connection,req.user,req.get('X-CSRF-Token'));
   const [existing]=await connection.execute('SELECT id,order_number,public_order_number,total,subtotal,discount_amount,coupon_code,order_channel,order_type,sales_org,customer_group,customer_type,payment_method,payment_environment FROM account_orders WHERE order_number=? AND user_id=?',[number,req.user.id]);
   if(existing.length){if(existing[0].payment_method!==input.paymentMethod)fail(409,'CHECKOUT_ALREADY_STARTED','This checkout was already started with a different payment method. Start a new checkout.');return {id:existing[0].id,number:publicOrderNumber(existing[0].public_order_number,existing[0].order_number),total:Number(existing[0].total),subtotal:Number(existing[0].subtotal),discount:Number(existing[0].discount_amount||0),couponCode:existing[0].coupon_code||null,paymentMethod:existing[0].payment_method,paymentEnvironment:existing[0].payment_environment,orderType:existing[0].order_type,salesOrg:existing[0].sales_org,customerGroup:existing[0].customer_group,customerType:existing[0].customer_type,...orderChannelDetails(existing[0].order_channel)};}
   const items=await pricedCart(connection,input.items);
   const quote=await couponQuote(connection,input.couponCode,req.user.id,items);
   const total=quote.total;
   if(input.expectedTotal!=null&&Math.round(input.expectedTotal*100)!==Math.round(total*100))fail(409,'PRICE_CHANGED','Product prices have changed. Review your updated cart before placing the order.');
   const id=randomUUID();
   const [[customer]] = await connection.execute('SELECT customer_group,customer_type FROM users WHERE id=?',[req.user.id]);
   const paymentEnvironment = input.paymentMethod === 'cashfree' ? config.CASHFREE_ENV : null;
   await connection.execute("INSERT INTO account_orders(id,user_id,order_number,status,currency,total,subtotal,payment_status,payment_method,payment_environment,shipping_address,billing_address,items,order_channel,order_type,sales_org,customer_group,customer_type) VALUES(?,?,?,'pending','INR',?,?,'unpaid',?,?,?,?,?,?,'ORDER','CHEN',?,?)",[id,req.user.id,number,total,quote.subtotal,input.paymentMethod,paymentEnvironment,JSON.stringify({...input.delivery,recipient:input.delivery.name,line1:input.delivery.address}),billingAddress?JSON.stringify(billingAddress):null,JSON.stringify(items),orderChannelFor('website-checkout'),customer?.customer_group||null,customer?.customer_type||null]);
   await connection.execute("INSERT INTO account_order_fulfillment_events(id,order_id,previous_status,fulfillment_status,note) VALUES(?,?,NULL,'pending','Order placed')",[randomUUID(),id]);
   if(quote.couponId){
    await connection.execute('UPDATE account_orders SET discount_amount=?,coupon_code=? WHERE id=?',[quote.discount,quote.couponCode,id]);
   }
   await connection.execute("INSERT INTO order_financial_reconciliations(order_id,history_complete,source,evidence_reference) VALUES(?,TRUE,'WebsiteCheckout',?)",[id,'checkout:'+input.requestId]);
   for(const item of items)await connection.execute('INSERT INTO account_order_items(id,order_id,product_id,product_name,quantity,unit_price) VALUES(?,?,?,?,?,?)',[randomUUID(),id,item.productId,item.name,item.quantity,item.unitPrice]);
   const [[created]]=await connection.execute('SELECT public_order_number FROM account_orders WHERE id=?',[id]);
   return {id,number:publicOrderNumber(created?.public_order_number,number),total,subtotal:quote.subtotal,discount:quote.discount,couponCode:quote.couponCode,paymentMethod:input.paymentMethod,paymentEnvironment,orderType:'ORDER',salesOrg:'CHEN',customerGroup:customer?.customer_group||'',customerType:customer?.customer_type||'Unverified',...orderChannelDetails(orderChannelFor('website-checkout'))};
  });
  return ok(res,{...order,currency:'INR',status:'pending',paymentStatus:'unpaid'},201);
 });
 return router;
}
