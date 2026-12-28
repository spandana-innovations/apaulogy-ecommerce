import type { APIRoute } from 'astro';
import { makeCaptcha } from '../../lib/captcha';
import { rateLimit, clientIp } from '../../lib/ratelimit';
export const prerender = false;

// Issues an image-tile captcha (prompt + 6 tiles + signed answer). The correct
// tile is encoded only in the HMAC signature, never in the DOM.
export const GET: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  // Light throttle so the issuer can't be hammered.
  const rl = await rateLimit(env, `captcha:${clientIp(request)}`, 60, 60);
  if (!rl.ok) return new Response(JSON.stringify({ ok: false, error: 'Please slow down.' }), { status: 429, headers: h });
  try {
    const c = await makeCaptcha(env);
    return new Response(JSON.stringify({ ok: true, prompt: c.prompt, tiles: c.tiles, nonce: c.nonce, exp: c.exp, sig: c.sig }), { headers: h });
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Verification is temporarily unavailable.' }), { status: 503, headers: h });
  }
};
