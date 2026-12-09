// Direct loopback-to-live requests use separate partitioned cookies; live-site
// sessions keep their existing first-party cookie names and SameSite=Lax policy.
export function isLocalBrowser(config, req) {
  return Boolean(config.production && config.localBrowserOrigins?.includes(req.get('Origin')));
}

export function sessionCookieName(config, req, admin = false) {
  if (isLocalBrowser(config, req)) return admin ? '__Host-essra_local_admin_session' : '__Host-essra_local_session';
  return admin ? config.adminCookieName : config.cookieName;
}

export function sessionCookieOptions(config, req) {
  return {
    httpOnly: true, secure: config.production, path: '/',
    sameSite: isLocalBrowser(config, req) ? 'none' : 'lax',
    ...(isLocalBrowser(config, req) ? { partitioned: true } : {}),
  };
}
