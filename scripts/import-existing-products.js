// One-time, non-destructive import of the four products previously displayed by the site.
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createPool,transaction } from '../src/db.js';
import { loadConfig } from '../src/config.js';
const pool=createPool(loadConfig());
try{
 const products=JSON.parse(await readFile(new URL('../data/initial-products.json',import.meta.url),'utf8'));
 let inserted=0;
 await transaction(pool,async connection=>{
  for(const product of products){
   const [found]=await connection.execute('SELECT id FROM products WHERE id=? OR slug=?',[product.id,product.slug]);if(found.length)continue;
   const [categories]=await connection.execute('SELECT id FROM category WHERE slug=?',[product.category]);
   const categoryId=categories[0]?.id||randomUUID();
   if(!categories.length)await connection.execute('INSERT INTO category(id,name,slug,image) VALUES(?,?,?,?)',[categoryId,product.categoryName,product.category,product.image]);
   await connection.execute('INSERT INTO products(id,slug,name,description,image,category_id,price,original_price,weight,tone,best_seller,customer_favorite,new_arrival,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[product.id,product.slug,product.name,product.description,product.image,categoryId,product.price,product.originalPrice,product.weight,product.tone,product.tabs.includes('best-sellers')?1:0,product.tabs.includes('favourites')?1:0,product.tabs.includes('new-arrivals')?1:0,inserted]);
   inserted++;
  }
 });
 console.log(`Imported ${inserted} existing products; existing records were preserved.`);
}finally{await pool.end();}
