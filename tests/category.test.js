import {test} from "node:test";
import assert from "node:assert/strict";
import {categoryInput,validCategoryImage,validateCategoryParent} from "../src/routes/category.routes.js";

test("category input validates slugs, images and display order",()=>{
  const data={name:"Dosa",slug:"Dosa",image:"https://example.com/dosa.webp",status:"Active",sortOrder:0};
  assert.equal(categoryInput.parse(data).slug,"dosa");
  for(const change of [{slug:"bad slug"},{image:"javascript:alert(1)"},{image:"data:image/svg+xml;base64,PHN2Zz4="},{sortOrder:-1},{parentId:"bad-id"}])
    assert.equal(categoryInput.safeParse({...data,...change}).success,false);
  assert.equal(validCategoryImage("https://user:password@example.com/image.png"),false);
});

test("subcategory validation prevents self references, cycles and nested subcategories",()=>{
  const rows=[{id:"root",parent_id:null},{id:"child",parent_id:"root"},{id:"other",parent_id:null}];
  validateCategoryParent(rows,"new","root");
  validateCategoryParent(rows,"child","other");
  for(const [id,parent] of [["root","root"],["new","child"],["root","other"],["new","missing"]])
    assert.throws(()=>validateCategoryParent(rows,id,parent),/top-level category/);
});

test('public categories read saved display data, exclude inactive rows and expose no mutations', async () => {
 const {default:express}=await import('express');
 const {publicCategoryRouter}=await import('../src/routes/category.routes.js');
 const {errorHandler}=await import('../src/http.js');
 const calls=[];
 const pool={execute:async sql=>{
  calls.push(sql);
  if(sql.includes('COUNT(*)'))return [[{total:1}]];
  return [[{id:'saved',name:'New category',slug:'new-category',image:'https://example.com/new.webp',sort_order:3}]];
 }};
 const app=express();app.use('/catalog/categories',publicCategoryRouter(pool));app.use(errorHandler);
 const server=app.listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 const base=`http://127.0.0.1:${server.address().port}/catalog/categories`;
 try {
  const response=await fetch(base);assert.equal(response.status,200);
  const body=await response.json();assert.equal(body.data.items[0].name,'New category');assert.equal(body.data.items[0].image,'https://example.com/new.webp');
  assert.ok(calls.every(sql=>sql.includes('c.active=1')&&sql.includes('p.active=1')));
  assert.ok(calls[1].includes('ORDER BY c.sort_order,c.name,c.id'));
  assert.equal((await fetch(base,{method:'POST'})).status,404);
  assert.equal((await fetch(base+'?pageSize=101')).status,422);
 } finally {await new Promise(resolve=>server.close(resolve));}
});
