/* Lightweight fixed-window rate limiter backed by the orders DB (Turso/D1).
 * Used to stop brute-force / enumeration of coupon & voucher codes. */
type Env = Record<string, any>;

/** Best client IP from Cloudflare headers. */
export function clientIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

/**
 * Count one hit for `key` and report whether it's still within `limit` per
 * `windowSec`. The increment is a single atomic UPSERT, so concurrent requests
 * can't undercount. Fails OPEN on any DB error (never blocks real customers if
 * the limiter itself breaks) — the code secrecy + short window are the backstop.
 */
export async function rateLimit(
  env: Env, key: string, limit = 12, windowSec = 60,
): Promise<{ ok: boolean; remaining: number; retryAfter: number }> {
  if (!env?.DB) return { ok: true, remaining: limit, retryAfter: 0 };
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSec);
  const bucket = `${key}:${windowStart}`;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, count INTEGER DEFAULT 0, reset_at INTEGER)`,
    ).run();
    const res: any = await env.DB.prepare(
      `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET count = count + 1
       RETURNING count`,
    ).bind(bucket, windowStart + windowSec).first();
    const count = Number(res?.count || 0);
    // Opportunistic cleanup of stale buckets (cheap, only now and then).
    if (Math.random() < 0.05) {
      try { await env.DB.prepare(`DELETE FROM rate_limits WHERE reset_at < ?`).bind(now - windowSec).run(); } catch {}
    }
    return { ok: count <= limit, remaining: Math.max(0, limit - count), retryAfter: windowStart + windowSec - now };
  } catch (e) {
    console.error('rateLimit error (failing open)', e);
    return { ok: true, remaining: limit, retryAfter: 0 };
  }
}

/**
 * Convenience guard for an endpoint: counts one hit for this request's IP under
 * `name` and, if over `limit` per `windowSec`, returns a ready 429 JSON Response.
 * Returns null when the request is allowed. Usage:
 *   const blocked = await tooMany(env, request, 'login', 8, 600);
 *   if (blocked) return blocked;
 */
export async function tooMany(
  env: Env, request: Request, name: string, limit: number, windowSec: number,
  message = 'Too many attempts. Please wait a little and try again.',
): Promise<Response | null> {
  const rl = await rateLimit(env, `${name}:${clientIp(request)}`, limit, windowSec);
  if (rl.ok) return null;
  return new Response(
    JSON.stringify({ ok: false, error: message }),
    { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(rl.retryAfter || windowSec) } },
  );
}
