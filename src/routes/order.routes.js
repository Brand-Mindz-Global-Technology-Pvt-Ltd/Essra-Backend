import { orderChannelFor, orderChannelDetails } from '../orderChannel.js';
import { validateAddress } from '../customerValidation.js';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction } from '../db.js';
import { lockCheckoutSession } from '../customerSession.js';
import { parse,text,ok,fail } from '../http.js';
const inputSchema=z.object({
 requestId:z.string().uuid(),expectedTotal:z.number().nonnegative().max(100000000).optional(),
 items:z.array(z.object({productId:text(100),quantity:z.number().int().min(1).max(99)}).strict()).min(1).max(100),
 delivery:z.object({name:text(100),email:z.string().trim().email().max(254),phone:text(30),address:text(250),city:text(100),region:text(100),postalCode:z.string().trim().max(20),country:text(100)}).strict(),
}).strict();
export function orderRouter(pool){
 const router=Router();
 router.post('/',async(req,res)=>{
  const input=parse(inputSchema,req.body);
  const address=validateAddress({phone:input.delivery.phone,line1:input.delivery.address,country:input.delivery.country,postalCode:input.delivery.postalCode});
  input.delivery={...input.delivery,phone:address.phone,country:address.country,postalCode:address.postalCode};
  const ids=input.items.map(item=>item.productId);
  if(new Set(ids).size!==ids.length)fail(422,'INVALID_ITEMS','Choose unique products for this order.');
  const number=`ESSRA-${input.requestId}`;
  const order=await transaction(pool,async connection=>{
   // Validate again after locking: middleware authentication can now be stale.
   await lockCheckoutSession(connection,req.user,req.get('X-CSRF-Token'));
   const [existing]=await connection.execute('SELECT id,order_number,total,order_channel FROM account_orders WHERE order_number=? AND user_id=?',[number,req.user.id]);
   if(existing.length)return {id:existing[0].id,number:existing[0].order_number,total:Number(existing[0].total),...orderChannelDetails(existing[0].order_channel)};
   const [rows]=await connection.execute(`SELECT p.id,p.name,p.price,p.active,p.in_stock,c.active category_active FROM products p LEFT JOIN category c ON c.id=p.category_id WHERE p.id IN (${ids.map(()=>'?').join(',')}) ORDER BY p.id FOR UPDATE`,ids);
   const items=input.items.map(item=>{
    const product=rows.find(row=>row.id===item.productId);
    if(!product||!product.active||!product.in_stock||product.category_active===0)fail(409,'PRODUCT_UNAVAILABLE','One or more products are no longer available. Refresh your cart.');
    const unitCents=Math.round(Number(product.price)*100);
    if(!Number.isSafeInteger(unitCents)||unitCents<0)fail(409,'PRODUCT_UNAVAILABLE','A product price could not be confirmed.');
    return {productId:item.productId,name:product.name,quantity:item.quantity,unitPrice:unitCents/100,lineTotal:unitCents*item.quantity/100};
   });
   const total=items.reduce((sum,item)=>sum+Math.round(item.lineTotal*100),0)/100;
   if(!Number.isFinite(total)||total>100000000)fail(422,'ORDER_LIMIT','This order exceeds the supported order amount. Contact support.');
   if(input.expectedTotal!=null&&Math.round(input.expectedTotal*100)!==Math.round(total*100))fail(409,'PRICE_CHANGED','Product prices have changed. Review your updated cart before placing the order.');
   const id=randomUUID();
   await connection.execute("INSERT INTO account_orders(id,user_id,order_number,status,currency,total,subtotal,payment_status,payment_method,shipping_address,items,order_channel) VALUES(?,?,?,'pending','INR',?,?,'unpaid','cash_on_delivery',?,?,?)",[id,req.user.id,number,total,total,JSON.stringify({...input.delivery,recipient:input.delivery.name,line1:input.delivery.address}),JSON.stringify(items),orderChannelFor('website-checkout')]);
   await connection.execute("INSERT INTO order_financial_reconciliations(order_id,history_complete,source,evidence_reference) VALUES(?,TRUE,'WebsiteCheckout',?)",[id,'checkout:'+input.requestId]);
   for(const item of items)await connection.execute('INSERT INTO account_order_items(id,order_id,product_id,product_name,quantity,unit_price) VALUES(?,?,?,?,?,?)',[randomUUID(),id,item.productId,item.name,item.quantity,item.unitPrice]);
   return {id,number,total,...orderChannelDetails(orderChannelFor('website-checkout'))};
  });
  return ok(res,{...order,currency:'INR',status:'pending',paymentStatus:'unpaid'},201);
 });
 return router;
}
