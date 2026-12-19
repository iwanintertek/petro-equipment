/**
 * Permanent (301) redirect from retired domains to the current production domain.
 * Path and query string are kept, so old QR stickers and bookmarks keep working.
 */
export const CANONICAL_ORIGIN = 'https://petro-equipment.vectorsync.web.id';
export const LEGACY_HOSTS = new Set(['equipment.vector-intertek.web.id']);

/** Returns the redirect target for a request on a legacy host, otherwise null. */
export function legacyRedirectTarget(hostHeader, requestUrl) {
  const host = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!LEGACY_HOSTS.has(host)) return null;
  const pathAndQuery = String(requestUrl || '/');
  return CANONICAL_ORIGIN + (pathAndQuery.startsWith('/') ? pathAndQuery : '/' + pathAndQuery);
}
