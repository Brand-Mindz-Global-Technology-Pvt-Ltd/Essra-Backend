import { migrate } from './migrate.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
if (!['localhost', '127.0.0.1', '::1'].includes(config.DB_HOST)) {
  throw new Error('Refusing test migration: DB_HOST must be loopback.');
}
if (!/_test$/.test(config.DB_NAME)) {
  throw new Error('Refusing test migration: DB_NAME must end with _test.');
}
if (config.NODE_ENV !== 'test') {
  throw new Error('Refusing test migration: NODE_ENV must be test.');
}

await migrate(config, process.argv.includes('--status'));
