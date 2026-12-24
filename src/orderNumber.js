// Public order references are short sequential labels. Database/API ownership
// checks continue to use the private UUID primary key.
export function publicOrderNumber(value, legacy = '') {
  if (value != null && /^\d+$/.test(String(value)))
    return `ESSRA-${String(value).padStart(6, '0')}`;
  // Keep historical mocks/old databases readable during rolling deployments.
  return String(legacy || 'Order reference unavailable');
}
