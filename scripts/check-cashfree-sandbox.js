import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
if (config.CASHFREE_ENV !== 'sandbox') throw new Error('Refusing sandbox check unless CASHFREE_ENV=sandbox.');
if (!config.CASHFREE_CLIENT_ID || !config.CASHFREE_CLIENT_SECRET || config.CASHFREE_CLIENT_ID.startsWith('replace-with-') || config.CASHFREE_CLIENT_SECRET.startsWith('replace-with-')) throw new Error('Set rotated sandbox credentials in the ignored Essra-Backend/.env.test file first.');
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 12_000);
try {
  const response = await fetch(`${config.cashfreeBaseUrl}/orders/essra_authcheck_${randomUUID().replaceAll('-', '')}`, {
    method: 'GET',
    signal: controller.signal,
    headers: {
      accept: 'application/json',
      'x-api-version': config.CASHFREE_API_VERSION,
      'x-client-id': config.CASHFREE_CLIENT_ID,
      'x-client-secret': config.CASHFREE_CLIENT_SECRET,
      'x-request-id': randomUUID(),
    },
  });
  if (response.status === 401 || response.status === 403) {
    console.error(`Cashfree sandbox authentication failed (HTTP ${response.status}). Check the rotated sandbox credentials.`);
    process.exitCode = 1;
  } else if (response.status === 404) {
    console.log('Cashfree sandbox authentication succeeded; the random probe order correctly did not exist (HTTP 404).');
  } else {
    console.log(`Cashfree sandbox endpoint responded with HTTP ${response.status}; credentials were not printed. Review this status with Cashfree before proceeding.`);
    process.exitCode = response.ok ? 0 : 1;
  }
  await response.body?.cancel();
} catch (error) {
  console.error(error.name === 'AbortError' ? 'Cashfree sandbox authentication timed out.' : 'Cashfree sandbox could not be reached.');
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
}
