import type { APIRoute } from 'astro';
import { checkCredentials, createSession, sessionCookie, roleHintCookie, authConfigured } from '../../../lib/admin-auth';
import { tooMany } from '../../../lib/ratelimit';
import { verifyCaptcha } from '../../../lib/captcha';
export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};

  // Brute-force protection: cap sign-in attempts per IP.
  const blocked = await tooMany(env, request, 'admin-login', 8, 600, 'Too many sign-in attempts. Please wait a few minutes and try again.');
  if (blocked) return blocked;

  // Fail closed if the signing secret isn't configured (sessions can't be trusted).
  if (!authConfigured(env)) {
    return new Response(JSON.stringify({ ok: false, error: 'Sign-in is temporarily unavailable. (Server not configured.)' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }

  let body: any = {};
  try { body = await request.json(); } catch {}

  // Human check 1: slide-to-verify.
  if (body.verified !== '1') {
    return new Response(JSON.stringify({ ok: false, error: 'Please complete the slider to verify.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }
  // Human check 2: image captcha (HMAC-verified; the answer was never in the DOM).
  if (!(await verifyCaptcha(env, Number(body.cap_chosen), String(body.cap_nonce || ''), Number(body.cap_exp), String(body.cap_sig || '')))) {
    return new Response(JSON.stringify({ ok: false, error: 'Please tap the correct image to verify.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  const user = (body.user || '').trim();
  const pass = body.pass || '';

  // Admin credentials -> admin session, routed to the dashboard.
  if (checkCredentials(user, pass, env)) {
    const token = await createSession(env);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.append('Set-Cookie', sessionCookie(token));
    headers.append('Set-Cookie', roleHintCookie());
    return new Response(JSON.stringify({ ok: true, role: 'admin', redirect: '/apaulogy-admin/' }), { status: 200, headers });
  }

  // Not an admin. (Customer accounts are not enabled yet; treat as invalid.)
  return new Response(JSON.stringify({ ok: false, error: 'Incorrect username or password.' }), {
    status: 401, headers: { 'Content-Type': 'application/json' },
  });
};
