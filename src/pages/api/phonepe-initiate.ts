import type { APIRoute } from 'astro';
import { phonepeConfig, phonepeToken } from '../../lib/payments';
import { createPendingOrder, redeemCoupon } from '../../lib/db';
import { getProduct, variantPrice } from '../../lib/catalog';
import { loadOverrides, liveProductFromMap } from '../../lib/live-catalog';
import { activeDiscounts, getCoupon, computeDiscount, voucherDeduction } from '../../lib/discounts';
import { cartWeight, getRates, shippingFor } from '../../lib/shipping';
import { notify } from '../../lib/notify';
export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const env = (locals as any)?.runtime?.env ?? {};
  const cfg = await phonepeConfig(env);
  if (!cfg.clientId || !cfg.clientSecret) return json({ error: 'PhonePe is not configured (client id/secret missing).' }, 503);

  let b: any = {}; try { b = await request.json(); } catch {}

  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (!rawItems.length) return json({ error: 'Your cart is empty.' }, 400);
  const customer = b.billing || {};

  // Recompute everything server-side from the trusted catalogue — never trust
  // client-supplied amount/shipping (mirrors /api/checkout).
  let subtotal = 0;
  const lines: any[] = [];
  const ovMap = await loadOverrides(env);                 // admin price/visibility overrides
  for (const it of rawItems) {
    const p = liveProductFromMap(ovMap, it.slug);          // merged price; null if hidden/missing
    if (!p) return json({ error: `Item not found: ${it.slug}` }, 400);
    if (p.stock_status === 'outofstock') return json({ error: `Sorry, "${p.name}" is sold out and has been removed — please update your cart.` }, 409);
    const qty = Math.max(1, Math.min(99, Math.floor(Number(it.quantity ?? it.qty) || 1)));
    const unit = variantPrice(p, it.variant);
    subtotal += unit * qty;
    lines.push({ slug: p.slug, name: p.name, variant: it.variant, quantity: qty, price: unit });
  }

  const discountLines = lines.map((l) => ({ slug: l.slug, price: l.price, quantity: l.quantity, category: getProduct(l.slug)?.primary_category }));
  const discs = await activeDiscounts(env);
  const coupon = b.coupon ? await getCoupon(env, b.coupon) : null;
  const { discount } = computeDiscount(discountLines, subtotal, discs, coupon);

  const zone = (customer.country && !/india/i.test(customer.country)) ? 'international' : 'domestic';
  const weight = cartWeight(rawItems.map((it: any) => ({ slug: it.slug, qty: it.quantity ?? it.qty })));
  const rates = await getRates(env, zone);
  // Shipping is always charged from the rate table — no free shipping, no Porter.
  const shipping = shippingFor(weight, rates);
  // Gift voucher applies against the whole order (subtotal after discounts + shipping).
  const grossTotal = Math.max(0, subtotal - discount) + shipping;
  const voucher = voucherDeduction(coupon, grossTotal);
  const amount = grossTotal - voucher;                          // paise, authoritative
  const couponCode = coupon ? String(coupon.code).toUpperCase() : null;
  const discountTotal = Math.min(subtotal + shipping, discount + voucher);

  const origin = env.SITE_URL || new URL(request.url).origin;

  // ---- Voucher covers the whole order — place it with NO PhonePe payment (₹0).
  if (amount <= 0 && voucher > 0) {
    if (!env.DB) return json({ error: 'Voucher orders are temporarily unavailable. Please try again later.' }, 503);
    try {
      const rec = await createPendingOrder(env.DB, {
        email: b.email || '', phone: b.phone || '',
        items: lines, subtotal, shipping, discount: discountTotal, total: 0, coupon: couponCode,
        billing: b.billing || null, shipping_address: b.billing || null,
        payment_method: 'voucher', status: 'processing',
      });
      // Order is complete now — mark the voucher used (atomic: never exceeds max_uses).
      await redeemCoupon(env.DB, couponCode);
      try {
        await notify(env, 'order_confirmation', {
          order_number: rec.orderNumber, email: b.email || '', phone: b.phone || '',
          name: (b.billing || {}).name, billing: b.billing || null, items: lines,
          subtotal, shipping, discount: discountTotal, total: 0, coupon: couponCode,
          payment_method: 'Gift voucher',
        });
      } catch (e) { console.error('voucher notify failed', e); }
      return json({ ok: true, free: true, redirect: `${origin}/order-confirmed/?ref=${encodeURIComponent(rec.orderNumber)}`, order_number: rec.orderNumber });
    } catch (e) {
      console.error('voucher order failed', e);
      return json({ error: 'Could not place your order. Please try again.' }, 500);
    }
  }

  if (amount < 100) return json({ error: 'Invalid amount.' }, 400);

  const merchantOrderId = 'APG' + Date.now() + Math.random().toString(36).slice(2, 7);

  // Persist a pending order (so it appears in admin + can be status-checked).
  // The voucher is marked used on successful payment, in the callback.
  let orderNumber = '';
  if (env.DB) {
    try {
      const rec = await createPendingOrder(env.DB, {
        email: b.email || '', phone: b.phone || '',
        items: lines, subtotal, shipping, discount: discountTotal, total: amount, coupon: couponCode,
        billing: b.billing || null, shipping_address: b.billing || null,
        phonepe_order_id: merchantOrderId, payment_method: 'phonepe',
      });
      orderNumber = rec.orderNumber;
    } catch (e) { console.error('phonepe order record failed', e); }
  }

  const payload = {
    merchantOrderId, amount, expireAfter: 1200,
    paymentFlow: { type: 'PG_CHECKOUT', merchantUrls: { redirectUrl: `${origin}/api/phonepe-callback?order=${merchantOrderId}` } },
    metaInfo: { udf1: (b.email || '').slice(0, 256), udf2: orderNumber },
  };

  try {
    const token = await phonepeToken(env, cfg);
    const r = await fetch(cfg.payHost + '/checkout/v2/pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `O-Bearer ${token}`, accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const d: any = await r.json();
    if (r.ok && d?.redirectUrl) return json({ ok: true, redirect: d.redirectUrl, order: merchantOrderId, order_number: orderNumber });
    // Initiation failed — nothing was charged and the voucher wasn't used; the
    // pending order stays unpaid and expires on its own.
    return json({ error: d?.message || d?.code || 'PhonePe initiation failed.', detail: d }, 502);
  } catch (e: any) {
    return json({ error: 'Could not reach PhonePe: ' + (e?.message || e) }, 502);
  }
};
function json(o: any, status = 200) { return new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } }); }
