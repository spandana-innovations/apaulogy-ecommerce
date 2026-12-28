import type { APIRoute } from 'astro';
import { ensureCustomerAuth, getCustomer, verifyPassword, createCustomerSession, sessionCookie, customerAuthReady } from '../../../lib/customer-auth';
import { checkCredentials, createSession, sessionCookie as adminSessionCookie, roleHintCookie, authConfigured } from '../../../lib/admin-auth';
import { tooMany } from '../../../lib/ratelimit';
export const prerender = false;
const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

export const POST: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};

  // Brute-force protection: this form accepts both customer AND admin credentials,
  // so it is throttled per IP just like the admin login.
  const blocked = await tooMany(env, request, 'acct-login', 10, 600, 'Too many sign-in attempts. Please wait a few minutes and try again.');
  if (blocked) return blocked;

  let b: any = {}; try { b = await request.json(); } catch {}
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  if (!email || !password) return j({ ok: false, error: 'Please enter your email and password.' }, 400);

  // Admin credentials on the same form → admin session + dashboard (no DB needed).
  // Trim the password so a pasted trailing space can't fail a correct password.
  if (authConfigured(env) && checkCredentials(email, password.trim(), env)) {
    const token = await createSession(env);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.append('Set-Cookie', adminSessionCookie(token));
    headers.append('Set-Cookie', roleHintCookie());
    return new Response(JSON.stringify({ ok: true, admin: true, redirect: '/apaulogy-admin/' }), { status: 200, headers });
  }

  // Customer login (needs the database + a configured signing secret).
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
