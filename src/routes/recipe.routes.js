import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parse, ok, fail } from '../http.js';
import { validCategoryImage } from './category.routes.js';

const categories = ['Breakfast', 'Lunch & Dinner', 'Quick Meals', 'Snacks', 'Sweets', 'Chutneys & Sides'];
const shortText = (max) => z.string().trim().min(1).max(max);
const image = z.string().max(80100).refine((value) => validCategoryImage(value), 'Use an HTTPS image URL or a valid JPEG, PNG or WebP image under 60 KB.');
const recipeStep = z.object({
  title: shortText(160),
  description: shortText(1500),
  image: z.union([z.literal(''), image]).default(''),
  imagePosition: z.enum(['left', 'center', 'right']).default('center'),
}).strict();
export const recipeInput = z.object({
  slug: z.string().trim().toLowerCase().min(1).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: shortText(220),
  category: z.enum(categories),
  eyebrow: z.string().trim().max(120).default(''),
  description: shortText(500),
  detailEyebrow: z.string().trim().max(160).default(''),
  detailDescription: shortText(1000),
  minutes: z.coerce.number().int().min(1).max(1440),
  servings: z.coerce.number().int().min(1).max(100),
  difficulty: z.enum(['Easy', 'Medium', 'Advanced']).default('Easy'),
  image,
  alt: shortText(250),
  ingredients: z.array(shortText(160)).min(1).max(80),
  kitchenEssentials: z.array(shortText(160)).max(40).default([]),
  chefTip: z.string().trim().max(2000).default(''),
  recipeSteps: z.array(recipeStep).min(1).max(40),
  steps: z.array(shortText(1500)).default([]),
  publishedAt: z.string().datetime().nullable().default(null),
  status: z.enum(['Draft', 'Published', 'Archived']).default('Draft'),
  expectedRevision: z.coerce.number().int().positive().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.status === 'Published' && !value.publishedAt) ctx.addIssue({ code: 'custom', path: ['publishedAt'], message: 'Choose a publication date before publishing.' });
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 80000) ctx.addIssue({ code: 'custom', path: ['recipeSteps'], message: 'Recipe content must be under 80 KB. Use hosted image URLs for step photos.' });
});

const paging = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(''),
  status: z.enum(['', 'Draft', 'Published', 'Archived']).default(''),
});
const columns = 'id,slug,title,category,eyebrow,description,detail_eyebrow,detail_description,minutes,servings,difficulty,image,hero_alt,ingredients,kitchen_essentials,chef_tip,recipe_steps,steps,published_at,status,revision';
const jsonValue = (value) => typeof value === 'string' ? JSON.parse(value) : value;
function shape(row, admin = false) {
  const publishedAt = row.published_at ? new Date(row.published_at).toISOString() : null;
  return {
    id: row.id, slug: row.slug, title: row.title, category: row.category,
    eyebrow: row.eyebrow, description: row.description,
    detailEyebrow: row.detail_eyebrow, detailDescription: row.detail_description,
    minutes: Number(row.minutes), servings: Number(row.servings), difficulty: row.difficulty,
    image: row.image, alt: row.hero_alt, ingredients: jsonValue(row.ingredients),
    kitchenEssentials: jsonValue(row.kitchen_essentials), chefTip: row.chef_tip,
    recipeSteps: jsonValue(row.recipe_steps), steps: jsonValue(row.steps),
    date: publishedAt ? publishedAt.slice(0, 10) : '', publishedAt,
    ...(admin ? { status: row.status, revision: Number(row.revision) } : {}),
  };
}

export function publicRecipeRouter(pool) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { page, pageSize } = parse(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(100) }), req.query);
    const where = "status='Published' AND published_at<=UTC_TIMESTAMP()";
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM recipe_posts WHERE ${where}`);
    const [rows] = await pool.execute(`SELECT ${columns} FROM recipe_posts WHERE ${where} ORDER BY published_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);
    return ok(res, { items: rows.map((row) => shape(row)), total: Number(count.total), page, pageSize });
  });
  router.get('/:slug', async (req, res) => {
    const slug = parse(z.string().trim().min(1).max(160), req.params.slug);
    const [rows] = await pool.execute(`SELECT ${columns} FROM recipe_posts WHERE slug=? AND status='Published' AND published_at<=UTC_TIMESTAMP()`, [slug]);
    if (!rows.length) return fail(404, 'NOT_FOUND', 'Recipe not found.');
    return ok(res, shape(rows[0]));
  });
  return router;
}

export function adminRecipeRouter(pool) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { page, pageSize, search, status } = parse(paging, req.query);
    const clauses = [], params = [];
    if (search) { clauses.push('(LOCATE(?,title)>0 OR LOCATE(?,slug)>0)'); params.push(search, search); }
    if (status) { clauses.push('status=?'); params.push(status); }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM recipe_posts${where}`, params);
    const [rows] = await pool.execute(`SELECT ${columns} FROM recipe_posts${where} ORDER BY updated_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
    return ok(res, { items: rows.map((row) => shape(row, true)), total: Number(count.total), page, pageSize, statuses: ['Draft', 'Published', 'Archived'], categories, capabilities: { create: true, update: true, delete: true } });
  });
  router.get('/:id', async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const [rows] = await pool.execute(`SELECT ${columns} FROM recipe_posts WHERE id=?`, [id]);
    if (!rows.length) fail(404, 'NOT_FOUND', 'Recipe not found.');
    return ok(res, shape(rows[0], true));
  });
  async function save(req, res) {
    const input = parse(recipeInput, req.body);
    const id = req.params.id ? parse(z.string().uuid(), req.params.id) : randomUUID();
    if (req.params.id && !input.expectedRevision) fail(422, 'REVISION_REQUIRED', 'Reload this recipe before saving.');
    const values = [input.slug, input.title, input.category, input.eyebrow, input.description, input.detailEyebrow, input.detailDescription, input.minutes, input.servings, input.difficulty, input.image, input.alt, JSON.stringify(input.ingredients), JSON.stringify(input.kitchenEssentials), input.chefTip, JSON.stringify(input.recipeSteps), JSON.stringify(input.steps), input.publishedAt ? new Date(input.publishedAt) : null, input.status];
    if (req.params.id) {
      const [result] = await pool.execute(`UPDATE recipe_posts SET slug=?,title=?,category=?,eyebrow=?,description=?,detail_eyebrow=?,detail_description=?,minutes=?,servings=?,difficulty=?,image=?,hero_alt=?,ingredients=?,kitchen_essentials=?,chef_tip=?,recipe_steps=?,steps=?,published_at=?,status=?,revision=revision+1 WHERE id=? AND revision=?`, [...values, id, input.expectedRevision]);
      if (!result.affectedRows) {
        const [[existing]] = await pool.execute('SELECT id FROM recipe_posts WHERE id=?', [id]);
        if (!existing) fail(404, 'NOT_FOUND', 'Recipe not found.');
        fail(409, 'REVISION_CONFLICT', 'This recipe changed elsewhere. Reload it before saving.');
      }
    } else {
      await pool.execute(`INSERT INTO recipe_posts(slug,title,category,eyebrow,description,detail_eyebrow,detail_description,minutes,servings,difficulty,image,hero_alt,ingredients,kitchen_essentials,chef_tip,recipe_steps,steps,published_at,status,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...values, id]);
    }
    return ok(res, { id }, req.params.id ? 200 : 201);
  }
  router.post('/', save);
  router.patch('/:id', save);
  router.delete('/:id', async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const [result] = await pool.execute('DELETE FROM recipe_posts WHERE id=?', [id]);
    if (!result.affectedRows) fail(404, 'NOT_FOUND', 'Recipe not found.');
    return res.status(204).end();
  });
  return router;
}
