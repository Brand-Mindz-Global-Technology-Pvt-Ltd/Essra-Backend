import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import express from 'express';
import cookieParser from 'cookie-parser';
import { migrate } from '../../scripts/migrate.js';
import { adminRouter } from '../../src/routes/admin.routes.js';
import { adminMiddleware } from '../../src/routes/adminAuth.routes.js';
import { contactRouter } from '../../src/routes/contact.routes.js';
import { digest } from '../../src/security.js';
import { errorHandler } from '../../src/http.js';

test('enquiries persist, remain admin-private, and support revision-checked triage with dynamic subjects', { skip: process.env.ESSRA_LOCAL_CUSTOMER_TEST !== '1', timeout: 90000 }, async (t) => {
  const options = { host: '127.0.0.1', port: 33317, user: 'root', password: 'essra_local_test_only', timezone: 'Z' };
  const dbName = `essra_enquiry_test_${randomUUID().replaceAll('-', '')}`;
  let root, pool, server;
  try {
    root = await mysql.createConnection(options);
    await root.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const config = { DB_HOST: options.host, DB_PORT: options.port, DB_USER: options.user, DB_PASSWORD: options.password, DB_NAME: dbName, DB_SSL: 'false', cookieName: 'essra_session', adminCookieName: 'essra_admin_session', production: false, localBrowserOrigins: [] };
    await migrate(config);
    pool = mysql.createPool({ ...options, database: dbName, connectionLimit: 6 });
    const adminId = randomUUID(), token = 'c'.repeat(64), csrf = 'enquiry-csrf';
    await pool.execute('INSERT INTO admin(id,name,email) VALUES(?,?,?)', [adminId, 'Enquiry Admin', 'essrafoods@gmail.com']);
    await pool.execute('INSERT INTO admin_sessions(token_hash,admin_id,csrf_token,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))', [digest(token), adminId, csrf]);
    const mail = { contactConfigured: false, async sendContactMessage() { throw new Error('not configured'); } };
    const app = express(); app.use(express.json({ limit: '3mb' })); app.use(cookieParser());
    app.use('/contact', contactRouter(pool, mail));
    app.use('/admin', adminRouter(pool, config, adminMiddleware(pool, config)));
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const optionsData = await (await fetch(base + '/contact/options')).json();
    const department = optionsData.data.departments.find((entry) => entry.name === 'Product Enquiry');
    assert.ok(department);
    const body = { name: 'Local Customer', email: 'customer@example.com', phone: '+919876543210', orderId: 'ESSRA-10', departmentId: department.id, message: 'Please provide product storage information.', website: '', attachment: { filename: '../label.png', contentType: 'image/png', content: Buffer.from([137,80,78,71,13,10,26,10]).toString('base64') } };
    const submitted = await fetch(base + '/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(submitted.status, 202);
    const accepted = (await submitted.json()).data; assert.equal(accepted.received, true);
    assert.equal((await fetch(base + '/admin/enquiries')).status, 401);
    const headers = { Cookie: `essra_admin_session=${token}`, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    const listing = await (await fetch(base + '/admin/enquiries', { headers })).json();
    assert.equal(listing.data.total, 1);
    const enquiry = listing.data.items[0]; assert.equal(enquiry.name, 'Local Customer'); assert.equal(enquiry.department, 'Product Enquiry'); assert.equal(enquiry.hasAttachment, true);
    const detail = await (await fetch(base + '/admin/enquiries/' + enquiry.id, { headers })).json();
    assert.equal(detail.data.message, body.message);
    assert.equal(detail.data.attachmentFilename, 'label.png');
    const attachment = await fetch(base + '/admin/enquiries/' + enquiry.id + '/attachment', { headers });
    assert.equal(attachment.status, 200); assert.match(attachment.headers.get('content-type'), /image\/png/);
    const saved = await fetch(base + '/admin/enquiries/' + enquiry.id, { method: 'PATCH', headers, body: JSON.stringify({ status: 'In Progress', adminNote: 'Requested product details.', expectedRevision: detail.data.revision }) });
    assert.equal(saved.status, 200);
    const updated = await (await fetch(base + '/admin/enquiries/' + enquiry.id, { headers })).json();
    assert.equal(updated.data.status, 'In Progress'); assert.equal(updated.data.adminNote, 'Requested product details.'); assert.equal(updated.data.events.length, 1);
    const stale = await fetch(base + '/admin/enquiries/' + enquiry.id, { method: 'PATCH', headers, body: JSON.stringify({ status: 'Resolved', adminNote: '', expectedRevision: detail.data.revision }) });
    assert.equal(stale.status, 409);
    const newDepartment = await fetch(base + '/admin/enquiries/departments', { method: 'POST', headers, body: JSON.stringify({ name: 'Wholesale Enquiry', description: 'Wholesale questions', sortOrder: 5, active: true }) });
    assert.equal(newDepartment.status, 201);
    const publicOptions = await (await fetch(base + '/contact/options')).json();
    assert.ok(publicOptions.data.departments.some((entry) => entry.name === 'Wholesale Enquiry'));
    const countBeforeBot = await pool.execute('SELECT COUNT(*) total FROM contact_enquiries');
    const bot = await fetch(base + '/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, website: 'spam' }) });
    assert.equal(bot.status, 202);
    const countAfterBot = await pool.execute('SELECT COUNT(*) total FROM contact_enquiries');
    assert.equal(Number(countAfterBot[0][0].total), Number(countBeforeBot[0][0].total));
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    if (pool) await pool.end();
    if (root) { await root.query(`DROP DATABASE IF EXISTS \`${dbName}\``); await root.end(); }
  }
});
