import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parse,ok,fail } from '../http.js';
import { validCategoryImage } from './category.routes.js';
export const productInput=z.object({
 name:z.string().trim().min(1).max(200),slug:z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
 description:z.string().trim().max(5000).default(''),image:z.string().max(80100).refine(validCategoryImage,'Upload a JPEG, PNG or WebP image or enter an HTTPS image URL.'),
 categoryId:z.union([z.literal(''),z.string().uuid()]).nullable().default(null),
 price:z.coerce.number().finite().min(0.01).max(1000000).refine(n=>Math.abs(n*100-Math.round(n*100))<0.000001,'Use at most two decimal places.'),
 originalPrice:z.preprocess(v=>v===''||v==null?null:v,z.coerce.number().finite().min(0).max(1000000).nullable()),
 weight:z.string().trim().min(1).max(40),tone:z.enum(['sage','peach','sand','rose']).default('sage'),
 status:z.enum(['Active','Inactive']).default('Active'),availability:z.enum(['In Stock','Out of Stock']).default('In Stock'),
 bestSeller:z.boolean().default(false),customerFavorite:z.boolean().default(false),newArrival:z.boolean().default(false),sortOrder:z.coerce.number().int().min(0).max(100000).default(0),
}).strict().refine(v=>v.originalPrice==null||v.originalPrice>=v.price,{path:['originalPrice'],message:'Original price must be at least the selling price.'});
export function publicProduct(r){return {id:r.id,slug:r.slug,name:r.name,description:r.description,image:r.image,imageAlt:`ESSRA ${r.name} ${r.weight} pack`,categoryId:r.category_id||'',category:r.category_slug||'',categoryName:r.category_name||'Uncategorised',price:Number(r.price),originalPrice:r.original_price==null?null:Number(r.original_price),currency:'INR',weight:r.weight,tone:r.tone,inStock:Boolean(r.in_stock),status:r.active?'Active':'Inactive',availability:r.in_stock?'In Stock':'Out of Stock',bestSeller:Boolean(r.best_seller),customerFavorite:Boolean(r.customer_favorite),newArrival:Boolean(r.new_arrival),tabs:[r.best_seller&&'best-sellers',r.customer_favorite&&'favourites',r.new_arrival&&'new-arrivals'].filter(Boolean),sortOrder:r.sort_order};}
const source='FROM products p LEFT JOIN category c ON c.id=p.category_id';
export function productRouter(pool,{publicRead=false}={}){
 const router=Router();
 router.get('/',async(req,res)=>{
  const {page,pageSize,search,status}=parse(z.object({page:z.coerce.number().int().min(1).max(100000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20),search:z.string().trim().max(100).default(''),status:z.enum(['','Active','Inactive']).default('')}),req.query);
  const clauses=publicRead?['p.active=1','(c.id IS NULL OR c.active=1)']:[],params=[];
  if(search){clauses.push('(LOCATE(?,p.name)>0 OR LOCATE(?,p.slug)>0)');params.push(search,search);}
  if(!publicRead&&status){clauses.push('p.active=?');params.push(status==='Active'?1:0);}
  const where=clauses.length?` WHERE ${clauses.join(' AND ')}`:'';
  const [[count]]=await pool.execute(`SELECT COUNT(*) total ${source}${where}`,params);
  const [rows]=await pool.execute(`SELECT p.*,c.name category_name,c.slug category_slug ${source}${where} ORDER BY p.sort_order,p.created_at,p.id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`,params);
  const result={items:rows.map(publicProduct),total:Number(count.total),page,pageSize};
  if(!publicRead){
   const [categories]=await pool.execute('SELECT id,name FROM category ORDER BY sort_order,name,id');
   result.statuses=['Active','Inactive'];result.capabilities={create:true,update:true,delete:true};
   result.fields=[{name:'name',label:'Product name',type:'text',required:true},{name:'slug',label:'Slug',type:'text',required:true},{name:'image',label:'Product image',type:'image',required:true},{name:'description',label:'Description',type:'textarea'},{name:'categoryId',label:'Category (optional)',type:'select',options:categories.map(c=>({value:c.id,label:c.name}))},{name:'price',label:'Selling price (INR)',type:'number',required:true},{name:'originalPrice',label:'Original price (optional)',type:'number'},{name:'weight',label:'Pack weight (e.g. 500g)',type:'text',required:true},... [['status','Visibility',['Active','Inactive']],['availability','Availability',['In Stock','Out of Stock']],['tone','Card colour',['sage','peach','sand','rose']]].map(([name,label,options])=>({name,label,type:'select',required:true,defaultValue:options[0],options:options.map(value=>({value,label:value}))})),{name:'bestSeller',label:'Best Sellers',type:'checkbox'},{name:'customerFavorite',label:'Customer Favorites',type:'checkbox'},{name:'newArrival',label:'New Arrivals',type:'checkbox'},{name:'sortOrder',label:'Display order',type:'number',defaultValue:0}];
  }
  return ok(res,result);
 });
 if(publicRead)return router;
 async function save(req,res){
  const input=parse(productInput,req.body),id=req.params.id?parse(z.string().min(1).max(100),req.params.id):randomUUID();
  if(input.categoryId){const [rows]=await pool.execute('SELECT id FROM category WHERE id=?',[input.categoryId]);if(!rows.length)fail(422,'INVALID_CATEGORY','Choose an existing category.');}
  if(req.params.id){const [rows]=await pool.execute('SELECT id FROM products WHERE id=?',[id]);if(!rows.length)fail(404,'NOT_FOUND','Product not found.');}
  const values=[input.name,input.slug,input.description,input.image,input.categoryId||null,input.price,input.originalPrice,input.weight,input.tone,input.status==='Active'?1:0,input.availability==='In Stock'?1:0,input.bestSeller?1:0,input.customerFavorite?1:0,input.newArrival?1:0,input.sortOrder];
  if(req.params.id)await pool.execute('UPDATE products SET name=?,slug=?,description=?,image=?,category_id=?,price=?,original_price=?,weight=?,tone=?,active=?,in_stock=?,best_seller=?,customer_favorite=?,new_arrival=?,sort_order=? WHERE id=?',[...values,id]);
  else await pool.execute('INSERT INTO products(name,slug,description,image,category_id,price,original_price,weight,tone,active,in_stock,best_seller,customer_favorite,new_arrival,sort_order,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[...values,id]);
  return ok(res,{id},req.params.id?200:201);
 }
 router.post('/',save);router.patch('/:id',save);
 router.delete('/:id',async(req,res)=>{const id=parse(z.string().min(1).max(100),req.params.id);const [result]=await pool.execute('DELETE FROM products WHERE id=?',[id]);if(!result.affectedRows)fail(404,'NOT_FOUND','Product not found.');return res.status(204).end();});
 return router;
}
