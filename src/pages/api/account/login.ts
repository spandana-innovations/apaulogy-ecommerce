import type { APIRoute } from 'astro';
import { ensureCustomerAuth, getCustomer, verifyPassword, createCustomerSession, sessionCookie, customerAuthReady } from '../../../lib/customer-auth';
import { tooMany } from '../../../lib/ratelimit';
import { verifyCaptcha } from '../../../lib/captcha';
export const prerender = false;
const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

// Customer sign-in ONLY. Admin sign-in is a separate flow (/api/admin/login);
// admin credentials are not accepted here.
export const POST: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};

  const blocked = await tooMany(env, request, 'acct-login', 10, 600, 'Too many sign-in attempts. Please wait a few minutes and try again.');
  if (blocked) return blocked;

  let b: any = {}; try { b = await request.json(); } catch {}
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  if (!email || !password) return j({ ok: false, error: 'Please enter your email and password.' }, 400);

  // Human checks: slider + image captcha.
  if (b.verified !== '1') return j({ ok: false, error: 'Please complete the slider to verify.' }, 400);
  if (!(await verifyCaptcha(env, Number(b.cap_chosen), String(b.cap_nonce || ''), Number(b.cap_exp), String(b.cap_sig || '')))) {
    return j({ ok: false, error: 'Please tap the correct image to verify.' }, 400);
  }

  if (!env.DB || !customerAuthReady(env)) return j({ ok: false, error: 'Accounts are temporarily unavailable.' }, 503);
  const emailLc = email.toLowerCase();
  await ensureCustomerAuth(env.DB);
  const c = await getCustomer(env.DB, emailLc);
  if (!c || !c.password_hash || !(await verifyPassword(password, c.password_hash, c.password_salt))) {
    return j({ ok: false, error: 'Invalid email or password.' }, 401);
  }
  const token = await createCustomerSession(env, emailLc, c.name || '');
  return new Response(JSON.stringify({ ok: true, name: c.name || '', email: emailLc }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': sessionCookie(token) } });
};
