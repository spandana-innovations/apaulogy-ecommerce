import type { APIRoute } from 'astro';
import { ensureCustomerAuth, getCustomer, verifyPassword, createCustomerSession, sessionCookie } from '../../../lib/customer-auth';
import { checkCredentials, createSession, sessionCookie as adminSessionCookie, roleHintCookie } from '../../../lib/admin-auth';
export const prerender = false;
const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

export const POST: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};
  let b: any = {}; try { b = await request.json(); } catch {}
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  if (!email || !password) return j({ ok: false, error: 'Please enter your email and password.' }, 400);

  // Admin credentials on the same form → admin session + dashboard (no DB needed).
  // Trim the password so a pasted trailing space can't fail a correct password.
  if (checkCredentials(email, password.trim(), env)) {
    const token = await createSession(env);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.append('Set-Cookie', adminSessionCookie(token));
    headers.append('Set-Cookie', roleHintCookie());
    return new Response(JSON.stringify({ ok: true, admin: true, redirect: '/apaulogy-admin/' }), { status: 200, headers });
  }

  // Customer login (needs the database).
  if (!env.DB) return j({ ok: false, error: 'Accounts are temporarily unavailable.' }, 503);
  const emailLc = email.toLowerCase();
  await ensureCustomerAuth(env.DB);
  const c = await getCustomer(env.DB, emailLc);
  if (!c || !c.password_hash || !(await verifyPassword(password, c.password_hash, c.password_salt))) {
    return j({ ok: false, error: 'Invalid email or password.' }, 401);
  }
  const token = await createCustomerSession(env, emailLc, c.name || '');
  return new Response(JSON.stringify({ ok: true, name: c.name || '', email: emailLc }), { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': sessionCookie(token) } });
};
