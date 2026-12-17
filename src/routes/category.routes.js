import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parse, ok, fail } from "../http.js";
import { transaction } from "../db.js";

export function validCategoryImage(value, maxBytes = 60000) {
  if (value.startsWith("https://")) {
    try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
  }
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== match[2]) return false;
  return match[1] === "jpeg" ? bytes.subarray(0,3).equals(Buffer.from([255,216,255]))
    : match[1] === "png" ? bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP";
}
export const categoryInput = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  image: z.string().max(80100).refine(validCategoryImage, "Upload a JPEG, PNG or WebP image under 60 KB, or use an HTTPS image URL."),
  parentId: z.union([z.literal(""),z.string().uuid()]).nullable().default(null),
  status: z.enum(["Active","Inactive"]).default("Active"),
  sortOrder: z.coerce.number().int().min(0).max(100000).default(0),
}).strict();

export function validateCategoryParent(rows, id, parentId) {
  if (!parentId) return;
  const parent = rows.find(row => row.id === parentId);
  if (!parent || parent.parent_id || parentId === id || rows.some(row => row.parent_id === id))
    fail(422,"INVALID_PARENT","Choose a top-level category. Categories with subcategories cannot become subcategories.");
}

export function categoryRouter(pool) {
  const router = Router();
  router.get("/", async (req,res) => {
    const { page,pageSize,search,status } = parse(z.object({
      page:z.coerce.number().int().min(1).max(100000).default(1),
      pageSize:z.coerce.number().int().min(1).max(100).default(20),
      search:z.string().trim().max(100).default(""), status:z.enum(["","Active","Inactive"]).default(""),
    }),req.query);
    const clauses=[],params=[];
    if(search){clauses.push("(LOCATE(?,c.name)>0 OR LOCATE(?,c.slug)>0)");params.push(search,search);}
    if(status){clauses.push("c.active=?");params.push(status === "Active" ? 1 : 0);}
    const where=clauses.length?` WHERE ${clauses.join(" AND ")}`:"";
    const [[count]]=await pool.execute(`SELECT COUNT(*) total FROM category c${where}`,params);
    const [rows]=await pool.execute(`SELECT c.*,p.name parentName FROM category c LEFT JOIN category p ON p.id=c.parent_id${where} ORDER BY c.sort_order,c.name,c.id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`,params);
    const [parents]=await pool.execute("SELECT id,name FROM category WHERE parent_id IS NULL ORDER BY sort_order,name,id");
    return ok(res,{items:rows.map(row=>({id:row.id,name:row.name,slug:row.slug,image:row.image,parentId:row.parent_id||"",parentName:row.parentName||"Top-level category",status:row.active?"Active":"Inactive",sortOrder:row.sort_order})),total:Number(count.total),statuses:["Active","Inactive"],capabilities:{create:true,update:true,delete:true},fields:[
      {name:"name",label:"Name",type:"text",required:true},
      {name:"slug",label:"Slug",type:"text",required:true},
      {name:"image",label:"Image",type:"image",required:true},
      {name:"parentId",label:"Parent category (optional)",type:"select",options:parents.map(row=>({value:row.id,label:row.name}))},
      {name:"status",label:"Status",type:"select",required:true,defaultValue:"Active",options:[{value:"Active",label:"Active"},{value:"Inactive",label:"Inactive"}]},
      {name:"sortOrder",label:"Display order",type:"number",defaultValue:0},
    ]});
  });
  async function save(req,res) {
    const input=parse(categoryInput,req.body),id=req.params.id?parse(z.string().uuid(),req.params.id):randomUUID();
    await transaction(pool,async connection=>{
      // Serialize hierarchy edits so concurrent saves cannot create cycles.
      const [rows]=await connection.execute("SELECT id,parent_id FROM category ORDER BY id FOR UPDATE");
      if(req.params.id&&!rows.some(row=>row.id===id))fail(404,"NOT_FOUND","Category not found.");
      validateCategoryParent(rows,id,input.parentId);
      const values=[input.name,input.slug,input.image,input.parentId||null,input.status==="Active"?1:0,input.sortOrder];
      if(req.params.id)await connection.execute("UPDATE category SET name=?,slug=?,image=?,parent_id=?,active=?,sort_order=? WHERE id=?",[...values,id]);
      else await connection.execute("INSERT INTO category(name,slug,image,parent_id,active,sort_order,id) VALUES(?,?,?,?,?,?,?)",[...values,id]);
    });
    return ok(res,{id},req.params.id?200:201);
  }
  router.post("/",save);
  router.patch("/:id",save);
  router.delete("/:id",async(req,res)=>{
    const id=parse(z.string().uuid(),req.params.id);
    await transaction(pool,async connection=>{
      const [rows]=await connection.execute("SELECT id,parent_id FROM category ORDER BY id FOR UPDATE");
      if(!rows.some(row=>row.id===id))fail(404,"NOT_FOUND","Category not found.");
      if(rows.some(row=>row.parent_id===id))fail(409,"CATEGORY_HAS_CHILDREN","Move or remove subcategories before deleting this category.");
      await connection.execute("DELETE FROM category WHERE id=?",[id]);
    });
    res.status(204).end();
  });
  return router;
}

// Public catalogue exposes only active category display data, never admin mutations.
export function publicCategoryRouter(pool) {
 const router=Router();
 router.get('/',async(req,res)=>{
  const {page,pageSize}=parse(z.object({page:z.coerce.number().int().min(1).max(100000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(100)}),req.query);
  const source='FROM category c LEFT JOIN category p ON p.id=c.parent_id WHERE c.active=1 AND (c.parent_id IS NULL OR p.active=1)';
  const [[count]]=await pool.execute(`SELECT COUNT(*) total ${source}`);
  const [rows]=await pool.execute(`SELECT c.id,c.name,c.slug,c.image,c.sort_order ${source} ORDER BY c.sort_order,c.name,c.id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
  return ok(res,{items:rows.map(row=>({id:row.id,name:row.name,slug:row.slug,image:row.image,sortOrder:row.sort_order})),total:Number(count.total)});
 });
 return router;
}
