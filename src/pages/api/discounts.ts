import type { APIRoute } from 'astro';
import { getCoupon } from '../../lib/discounts';
import { rateLimit, clientIp } from '../../lib/ratelimit';
export const prerender = false;

export const GET: APIRoute = async ({ url, request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};
  const code = (url.searchParams.get('coupon') || '').trim();
  const headers = { 'Content-Type': 'application/json' };
  if (!code) return new Response(JSON.stringify({ ok: true, coupon: null }), { headers });

  // Throttle code guessing per IP — vouchers carry real cash value, so this
  // endpoint must not be usable as a fast enumeration oracle. 12 tries/minute
  // is generous for a human applying a code, prohibitive for brute force.
  const rl = await rateLimit(env, `coupon:${clientIp(request)}`, 12, 60);
  if (!rl.ok) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Too many attempts. Please wait a minute and try again.' }),
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfter || 60) } },
    );
  }

  const coupon = await getCoupon(env, code);
  return new Response(
    JSON.stringify({ ok: true, coupon: coupon ? { kind: coupon.kind, value: coupon.value, min_order: coupon.min_order } : null }),
    { headers },
  );
};
