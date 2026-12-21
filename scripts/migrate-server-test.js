import mysql from 'mysql2/promise';
import { migrate } from './migrate.js';
import { loadConfig } from '../src/config.js';
import { assertMySql, dbOptions } from '../src/db.js';

const required = [
  'SERVER_TEST_MIGRATION_APPROVED',
  'SERVER_TEST_APPROVED_DB_HOST',
  'SERVER_TEST_APPROVED_DB_NAME',
  'SERVER_TEST_APPROVED_DB_USER',
  'SERVER_TEST_APPROVED_DB_SERVER_ID',
];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing server-test guard variable: ${key}`);
}
if (process.env.SERVER_TEST_MIGRATION_APPROVED !== 'true') {
  throw new Error('Server-test migration requires explicit per-run approval.');
}

const config = loadConfig();
if (config.NODE_ENV !== 'test' || config.production) throw new Error('Server-test migration requires NODE_ENV=test.');
if (config.DB_SSL !== 'true') throw new Error('Server-test migration requires verified database TLS (DB_SSL=true).');
if (!/_test$/.test(config.DB_NAME)) throw new Error('Server-test database name must end with _test.');
if (config.DB_HOST !== process.env.SERVER_TEST_APPROVED_DB_HOST || config.DB_NAME !== process.env.SERVER_TEST_APPROVED_DB_NAME || config.DB_USER !== process.env.SERVER_TEST_APPROVED_DB_USER) {
  throw new Error('Database host, name or user does not match the explicit server-test approval.');
}
if (config.DB_NAME === 'u761928665_essra' || config.DB_USER === 'u761928665_essra') {
  throw new Error('Production ESSRA database identity is forbidden for server-test migration.');
}

const connection = await mysql.createConnection({ ...dbOptions(config), connectTimeout: 12000 });
try {
  await assertMySql(connection);
  const [[identity]] = await connection.query('SELECT VERSION() version, @@hostname serverId, DATABASE() databaseName, CURRENT_USER() currentUser, CURRENT_ROLE() currentRole');
  if (identity.serverId !== process.env.SERVER_TEST_APPROVED_DB_SERVER_ID || identity.databaseName !== process.env.SERVER_TEST_APPROVED_DB_NAME) {
    throw new Error('Connected MariaDB server or selected database does not match the explicit server-test approval.');
  }
  const parsedUser = /^([^@]+)@(.+)$/.exec(identity.currentUser);
  if (!parsedUser || parsedUser[1] !== process.env.SERVER_TEST_APPROVED_DB_USER) throw new Error('Connected database grant identity does not match the approved restricted test user.');
  if (identity.currentRole && identity.currentRole !== 'NONE') throw new Error('Server-test database user has an active role; role grants must be explicitly reviewed before migration.');
  const grantee = `\`${parsedUser[1]}\`@\`${parsedUser[2]}\``;
  const [globalPrivileges] = await connection.execute('SELECT PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=?', [grantee]);
  if (globalPrivileges.some((row) => row.PRIVILEGE_TYPE !== 'USAGE')) throw new Error('Server-test database user has global privileges; migration refused.');
  const [otherSchemaGrants] = await connection.execute('SELECT SCHEMA_NAME FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=? AND SCHEMA_NAME<>?', [grantee, process.env.SERVER_TEST_APPROVED_DB_NAME]);
  if (otherSchemaGrants.length) throw new Error('Server-test database user has privileges on another schema; migration refused.');
  const [otherTableGrants] = await connection.execute('SELECT TABLE_SCHEMA FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE=? AND TABLE_SCHEMA<>?', [grantee, process.env.SERVER_TEST_APPROVED_DB_NAME]);
  if (otherTableGrants.length) throw new Error('Server-test database user has table privileges outside the test schema; migration refused.');
  const [otherColumnGrants] = await connection.execute('SELECT TABLE_SCHEMA FROM information_schema.COLUMN_PRIVILEGES WHERE GRANTEE=? AND TABLE_SCHEMA<>?', [grantee, process.env.SERVER_TEST_APPROVED_DB_NAME]);
  if (otherColumnGrants.length) throw new Error('Server-test database user has column privileges outside the test schema; migration refused.');
  console.log(`Verified isolated migration target: MariaDB ${identity.version}; approved test schema and restricted user.`);
} finally {
  await connection.end();
}

await migrate(config, process.argv.includes('--status'));
