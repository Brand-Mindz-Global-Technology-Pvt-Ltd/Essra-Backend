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
