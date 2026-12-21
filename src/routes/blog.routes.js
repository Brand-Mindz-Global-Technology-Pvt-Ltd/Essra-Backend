import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parse, ok, fail } from '../http.js';
import { validCategoryImage } from './category.routes.js';

const textRow = z.object({ title: z.string().trim().min(1).max(180), text: z.string().trim().min(1).max(5000) }).strict();
const contentSchema = z.object({
  introduction: z.string().trim().max(10000).default(''),
  summary: z.string().trim().max(3000).default(''),
  sections: z.array(z.object({ id: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/), heading: z.string().trim().min(1).max(180), headingContinuation: z.string().trim().max(180).default(''), highlight: z.string().trim().max(120).default(''), paragraphs: z.array(z.string().trim().min(1).max(5000)).max(12) }).strict()).max(20).default([]),
  preparation: z.object({ heading: z.string().trim().min(1).max(180), introduction: z.string().trim().max(2000).default(''), steps: z.array(textRow).max(30) }).strict().nullable().default(null),
  comparison: z.object({ heading: z.string().trim().min(1).max(180), introduction: z.string().trim().max(2000).default(''), columns: z.array(z.string().trim().min(1).max(120)).length(3), rows: z.array(z.array(z.string().trim().max(500)).length(3)).max(30) }).strict().nullable().default(null),
  closing: z.object({ tipsHeading: z.string().trim().max(180).default(''), tips: z.array(textRow).max(30).default([]), modernHeading: z.string().trim().max(180).default(''), modernHighlight: z.string().trim().max(120).default(''), modernText: z.string().trim().max(5000).default(''), finalHeading: z.string().trim().max(180).default(''), finalText: z.string().trim().max(5000).default('') }).strict().nullable().default(null),
  faqHeading: z.string().trim().max(180).default('Frequently Asked Questions'),
  faq: z.array(z.object({ question: z.string().trim().min(1).max(500), answer: z.string().trim().min(1).max(5000) }).strict()).max(50).default([]),
  referencesHeading: z.string().trim().max(180).default('References'),
  references: z.array(z.object({ label: z.string().trim().min(1).max(300), url: z.string().url().max(2000).refine(value => { try { return new URL(value).protocol === 'https:'; } catch { return false; } }, 'Reference links must use HTTPS.') }).strict()).max(50).default([]),
}).strict();
export const blogPostInput = z.object({
  slug: z.string().trim().toLowerCase().min(1).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().trim().min(3).max(220),
  heading: z.string().trim().min(1).max(180),
  highlight: z.string().trim().max(120).default(''),
  description: z.string().trim().min(1).max(500),
  image: z.string().max(80100).refine(validCategoryImage, 'Use an HTTPS image URL or a valid JPEG, PNG or WebP image.'),
  heroAlt: z.string().trim().min(1).max(250),
  author: z.string().trim().min(1).max(120),
  authorDescription: z.string().trim().max(500).default(''),
  readingMinutes: z.coerce.number().int().min(1).max(240),
  publishedAt: z.string().datetime().nullable().default(null),
  status: z.enum(['Draft', 'Published', 'Archived']).default('Draft'),
  relatedStory: z.boolean().default(false),
  content: contentSchema,
  expectedRevision: z.coerce.number().int().positive().optional(),
}).strict().superRefine((v, ctx) => {
  if (Buffer.byteLength(JSON.stringify(v.content), 'utf8') > 60000) ctx.addIssue({ code: 'custom', path: ['content'], message: 'Article content must be under 60 KB.' });
  if (v.status === 'Published' && !v.publishedAt) ctx.addIssue({ code: 'custom', path: ['publishedAt'], message: 'Set a publication date before publishing.' });
});
const paging = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20), search: z.string().trim().max(100).default(''), status: z.enum(['', 'Draft', 'Published', 'Archived']).default('') });
const parseJson = (value) => typeof value === 'string' ? JSON.parse(value) : value;
function publicPost(row) {
  const content = parseJson(row.content);
  return { id: row.id, slug: row.slug, title: row.title, heading: row.heading, highlight: row.highlight, description: row.description, image: row.image, imageAlt: row.hero_alt, heroAlt: row.hero_alt, publishedAt: row.published_at ? new Date(row.published_at).toISOString().slice(0, 10) : '', publishedLabel: row.published_at ? new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(row.published_at)) : '', relatedStory: Boolean(row.related_story), content: { ...content, author: row.author, authorDescription: row.author_description, readingMinutes: Number(row.reading_minutes), publishedAt: row.published_at ? new Date(row.published_at).toISOString().slice(0, 10) : '', publishedLabel: row.published_at ? new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(row.published_at)) : '' } };
}
function adminPost(row) { return { ...publicPost(row), status: row.status, revision: Number(row.revision), publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null }; }
const columns = 'id,slug,title,heading,highlight,description,image,hero_alt,author,author_description,reading_minutes,published_at,status,related_story,content,revision';

export function publicBlogRouter(pool) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { page, pageSize } = parse(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(100) }), req.query);
    const [[count]] = await pool.execute("SELECT COUNT(*) total FROM blog_posts WHERE status='Published' AND published_at<=UTC_TIMESTAMP()");
    const [rows] = await pool.execute(`SELECT ${columns} FROM blog_posts WHERE status='Published' AND published_at<=UTC_TIMESTAMP() ORDER BY published_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);
    return ok(res, { items: rows.map(publicPost), total: Number(count.total), page, pageSize });
  });
  router.get('/:slug', async (req, res) => {
    const slug = parse(z.string().trim().min(1).max(160), req.params.slug);
    const [rows] = await pool.execute(`SELECT ${columns} FROM blog_posts WHERE slug=? AND status='Published' AND published_at<=UTC_TIMESTAMP()`, [slug]);
    if (!rows.length) return fail(404, 'NOT_FOUND', 'Article not found.');
    return ok(res, publicPost(rows[0]));
  });
  return router;
}

export function adminBlogRouter(pool) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { page, pageSize, search, status } = parse(paging, req.query);
    const where = [], params = [];
    if (search) { where.push('(LOCATE(?,title)>0 OR LOCATE(?,slug)>0)'); params.push(search, search); }
    if (status) { where.push('status=?'); params.push(status); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const [[count]] = await pool.execute(`SELECT COUNT(*) total FROM blog_posts${clause}`, params);
    const [rows] = await pool.execute(`SELECT ${columns} FROM blog_posts${clause} ORDER BY updated_at DESC,id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
    return ok(res, { items: rows.map(adminPost), total: Number(count.total), page, pageSize, statuses: ['Draft', 'Published', 'Archived'], capabilities: { create: true, update: true, delete: true } });
  });
  router.get('/:id', async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const [rows] = await pool.execute(`SELECT ${columns} FROM blog_posts WHERE id=?`, [id]);
    if (!rows.length) return fail(404, 'NOT_FOUND', 'Article not found.');
    return ok(res, adminPost(rows[0]));
  });
  async function save(req, res) {
    const input = parse(blogPostInput, req.body);
    const id = req.params.id ? parse(z.string().uuid(), req.params.id) : randomUUID();
    if (req.params.id && !input.expectedRevision) fail(422, 'REVISION_REQUIRED', 'Reload the article before saving.');
    const values = [input.slug, input.title, input.heading, input.highlight, input.description, input.image, input.heroAlt, input.author, input.authorDescription, input.readingMinutes, input.publishedAt ? new Date(input.publishedAt) : null, input.status, input.relatedStory ? 1 : 0, JSON.stringify(input.content)];
    if (req.params.id) {
      const [result] = await pool.execute(`UPDATE blog_posts SET slug=?,title=?,heading=?,highlight=?,description=?,image=?,hero_alt=?,author=?,author_description=?,reading_minutes=?,published_at=?,status=?,related_story=?,content=?,revision=revision+1 WHERE id=? AND revision=?`, [...values, id, input.expectedRevision]);
      if (!result.affectedRows) {
        const [[existing]] = await pool.execute('SELECT id FROM blog_posts WHERE id=?', [id]);
        if (!existing) fail(404, 'NOT_FOUND', 'Article not found.');
        fail(409, 'REVISION_CONFLICT', 'This article changed elsewhere. Reload it before saving.');
      }
    } else await pool.execute('INSERT INTO blog_posts(slug,title,heading,highlight,description,image,hero_alt,author,author_description,reading_minutes,published_at,status,related_story,content,id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [...values, id]);
    return ok(res, { id }, req.params.id ? 200 : 201);
  }
  router.post('/', save);
  router.patch('/:id', save);
  router.delete('/:id', async (req, res) => {
    const id = parse(z.string().uuid(), req.params.id);
    const [result] = await pool.execute('DELETE FROM blog_posts WHERE id=?', [id]);
    if (!result.affectedRows) fail(404, 'NOT_FOUND', 'Article not found.');
    return res.status(204).end();
  });
  return router;
}
