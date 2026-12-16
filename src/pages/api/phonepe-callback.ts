import type { APIRoute } from 'astro';
import { phonepeConfig, phonepeToken } from '../../lib/payments';
import { markPhonePePaid, releaseCoupon } from '../../lib/db';
import { notify } from '../../lib/notify';
export const prerender = false;

async function handle(request: Request, env: any) {
  const cfg = await phonepeConfig(env);
  const url = new URL(request.url);
  const merchantOrderId = url.searchParams.get('order') || '';
  const origin = env.SITE_URL || url.origin;
  if (!merchantOrderId || !cfg.clientId) return Response.redirect(`${origin}/checkout/?pp=error`, 302);

  try {
    const token = await phonepeToken(env, cfg);
    const r = await fetch(`${cfg.payHost}/checkout/v2/order/${encodeURIComponent(merchantOrderId)}/status`, {
      method: 'GET',
      headers: { Authorization: `O-Bearer ${token}`, accept: 'application/json' },
    });
    const d: any = await r.json();
    const state = d?.state || d?.payload?.state;
    if (r.ok && state === 'COMPLETED') {
      // The voucher was already claimed at initiation — do NOT increment again
      // here. Email + status flip run only on the call that transitions the
      // order out of 'pending' (the callback can be hit more than once).
      try {
        if (env.DB) {
          const transitioned = await markPhonePePaid(env.DB, merchantOrderId, 'processing');
          if (transitioned) {
            const o: any = await env.DB.prepare(`SELECT * FROM orders WHERE phonepe_order_id=?`).bind(merchantOrderId).first();
            if (o) { const bill=o.billing_json?JSON.parse(o.billing_json):{}; const items=((await env.DB.prepare(`SELECT name,variant,price,quantity FROM order_items WHERE order_number=?`).bind(o.order_number).all()).results)||[]; await notify(env,'order_confirmation',{order_number:o.order_number,email:o.email,phone:o.phone,name:bill.name,billing:bill,items,subtotal:o.subtotal,shipping:o.shipping,discount:o.discount,total:o.total,coupon:o.coupon,payment_method:'PhonePe'}); }
          }
        }
      } catch (e) { console.error('phonepe notify failed', e); }
      return Response.redirect(`${origin}/order-confirmed/?ref=${encodeURIComponent(merchantOrderId)}&via=phonepe`, 302);
    }
    if (state === 'PENDING') {
      // Still in flight — keep the order (and the voucher claim) pending.
      return Response.redirect(`${origin}/checkout/?pp=pending&order=${encodeURIComponent(merchantOrderId)}`, 302);
    }
    // Definitive failure/cancel — release the claimed voucher once, when the
    // order actually transitions to 'failed'.
    try {
      if (env.DB && state && state !== 'PENDING') {
        const failed = await markPhonePePaid(env.DB, merchantOrderId, 'failed');
        if (failed) { const o: any = await env.DB.prepare(`SELECT coupon FROM orders WHERE phonepe_order_id=?`).bind(merchantOrderId).first(); if (o?.coupon) await releaseCoupon(env.DB, o.coupon); }
      }
    } catch (e) { console.error('phonepe release failed', e); }
    return Response.redirect(`${origin}/checkout/?pp=failed`, 302);
  } catch {
    return Response.redirect(`${origin}/checkout/?pp=error`, 302);
  }
}
export const GET: APIRoute = async ({ request, locals }) => handle(request, (locals as any)?.runtime?.env ?? {});
export const POST: APIRoute = async ({ request, locals }) => handle(request, (locals as any)?.runtime?.env ?? {});
