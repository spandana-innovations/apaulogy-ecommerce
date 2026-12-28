import { defineMiddleware } from 'astro:middleware';
import { verifySession, readCookie, ADMIN_COOKIE } from './lib/admin-auth';
import { getSiteMode } from './lib/admin-data';
import { tursoDB, tursoConfigured } from './lib/turso';

const PUBLIC = ['/apaulogy-admin/login', '/api/admin/login', '/api/admin/logout'];

/* Security headers for SSR (worker-served) responses. The static storefront gets
 * these from public/_headers, but Cloudflare Pages does NOT apply _headers to
 * worker-rendered routes (the admin pages and /api/*), so we set them here too.
 * Keep the CSP in sync with public/_headers. */
const CSP = "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self'; img-src 'self' data: https:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; connect-src 'self' https://api.postalpincode.in https://*.razorpay.com; frame-src 'self' https://*.razorpay.com https://www.google.com; form-action 'self'; upgrade-insecure-requests";

function harden(res: Response): Response {
  // Mutate in place so Set-Cookie headers (admin login) are never disturbed.
  try {
    const h = res.headers;
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('X-Frame-Options', 'SAMEORIGIN');
    h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    h.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=(self)');
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!h.has('Content-Security-Policy')) h.set('Content-Security-Policy', CSP);
  } catch { /* immutable response headers — leave as-is */ }
  return res;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const url = new URL(context.request.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  // Worker-served routes (admin + API) are the ones _headers can't reach.
  const isWorkerRoute = path.startsWith('/apaulogy-admin') || path.startsWith('/api/');

  // Construction mode: show a maintenance page for the public storefront (admin stays reachable).
  const env0 = (context.locals as any)?.runtime?.env ?? {};
  try { if (tursoConfigured(env0) && !env0.__dbInjected) { env0.DB = tursoDB(env0); env0.__dbInjected = true; } } catch {}
  const isAdminPath = path.startsWith('/apaulogy-admin') || path.startsWith('/api/admin');
  const isAssetish = path.startsWith('/api/') || /\.[a-z0-9]+$/i.test(path);
  if (!isAdminPath && !isAssetish) {
    try {
      const mode = await getSiteMode(env0);
      if (mode === 'construction') {
        return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>aPaulogy — back soon</title><div style="font-family:Georgia,serif;max-width:460px;margin:20vh auto;padding:0 1.5rem;text-align:center;color:#111"><img src="/favicon.svg" width="52" height="52" style="margin-bottom:1rem"><h1 style="font-weight:600;font-size:1.8rem">We\'ll be right back</h1><p style="color:#666;font-family:system-ui;line-height:1.6">The aPaulogy gallery is briefly closed for updates. Please check back shortly.</p></div>',
          { status: 503, headers: { 'Content-Type': 'text/html', 'Retry-After': '3600' } });
      }
    } catch {}
  }

  const guarded = path.startsWith('/apaulogy-admin') || path.startsWith('/api/admin');
  if (!guarded || PUBLIC.includes(path)) {
    const res = await next();
    return isWorkerRoute ? harden(res) : res;
  }

  // #16 — the admin is desktop-only; block phones.
  const ua = context.request.headers.get('user-agent') || '';
  const isMobile = /Mobi|Android|iPhone|iPod|Windows Phone/i.test(ua) && !/iPad|Tablet/i.test(ua);
  if (isMobile && path.startsWith('/apaulogy-admin')) {
    return harden(new Response('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div style="font-family:Georgia,serif;max-width:420px;margin:22vh auto;padding:0 1.5rem;text-align:center;color:#111"><h1 style="font-weight:600">Desktop only</h1><p style="color:#666;font-family:system-ui">The aPaulogy admin is available on a computer, not on mobile. Please sign in from a desktop.</p><a href="/" style="color:#111">← Back to the store</a></div>',
      { status: 403, headers: { 'Content-Type': 'text/html' } }));
  }

  const env = (context.locals as any)?.runtime?.env ?? {};
  const token = readCookie(context.request, ADMIN_COOKIE);
  let ok = false;
  try { ok = await verifySession(token, env); } catch { ok = false; } // never 1101 on a bad/absent session
  if (ok) { const res = await next(); return harden(res); }

  if (path.startsWith('/api/')) {
    return harden(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
  }
  // Unauthenticated admin page → send to the admin login, not the storefront.
  return harden(context.redirect('/apaulogy-admin/login'));
});
