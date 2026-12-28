import type { APIRoute } from 'astro';
import { tooMany } from '../../lib/ratelimit';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const env = locals.runtime.env;
  // Anti-spam: cap contact submissions per IP.
  const blocked = await tooMany(env, request, 'contact', 5, 600);
  if (blocked) return blocked;
  let data: { name?: string; email?: string; message?: string };
  try {
    data = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false }), { status: 400 });
  }
  if (!data.email || !data.message) {
    return new Response(JSON.stringify({ ok: false, error: 'missing fields' }), { status: 400 });
  }
  // Bound field sizes so the table can't be stuffed with huge payloads.
  const name = (data.name ?? '').slice(0, 200) || null;
  const email = String(data.email).slice(0, 200);
  const message = String(data.message).slice(0, 5000);
  try {
    await env.DB.prepare(
      `INSERT INTO messages (name, email, message) VALUES (?, ?, ?)`,
    ).bind(name, email, message).run();
  } catch (err) {
    console.error('contact error', err);
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
