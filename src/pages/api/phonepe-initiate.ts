import type { APIRoute } from 'astro';
import { phonepeConfig, phonepeToken } from '../../lib/payments';
import { createPendingOrder, redeemCoupon, releaseCoupon, markPhonePePaid } from '../../lib/db';
import { getProduct, variantPrice } from '../../lib/catalog';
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
  for (const it of rawItems) {
    const p = getProduct(it.slug);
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

  // One-time voucher/coupon: atomically CLAIM a redemption up front, so two
  // simultaneous checkouts can never both redeem it (a single conditional
  // UPDATE — never check `uses` first and increment later). The claim is
  // released again below if the order can't be placed or PhonePe init fails.
  const needsClaim = !!(couponCode && Number((coupon as any).max_uses || 0) > 0);
  if (needsClaim && !env.DB) return json({ error: 'Voucher redemption is temporarily unavailable. Please try again later.' }, 503);
  if (needsClaim) {
    const claimed = await redeemCoupon(env.DB, couponCode);
    if (!claimed) return json({ error: 'This voucher has already been used or has expired.' }, 409);
  }

  // ---- Fully covered by a gift voucher — place the order with NO PhonePe payment.
  if (amount <= 0 && voucher > 0) {
    try {
      const rec = await createPendingOrder(env.DB, {
        email: b.email || '', phone: b.phone || '',
        items: lines, subtotal, shipping, discount: discountTotal, total: 0, coupon: couponCode,
        billing: b.billing || null, shipping_address: b.billing || null,
        payment_method: 'voucher', status: 'processing',
      });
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
      await releaseCoupon(env.DB, couponCode);   // placing failed -> give the voucher back
      return json({ error: 'Could not place your order. Please try again.' }, 500);
    }
  }

  if (amount < 100) { if (needsClaim) await releaseCoupon(env.DB, couponCode); return json({ error: 'Invalid amount.' }, 400); }

  const merchantOrderId = 'APG' + Date.now() + Math.random().toString(36).slice(2, 7);

  // Persist a pending order (so it appears in admin + can be status-checked).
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
    } catch (e) {
      console.error('phonepe order record failed', e);
      // Can't track the order -> don't take payment against the voucher.
      if (needsClaim) { await releaseCoupon(env.DB, couponCode); return json({ error: 'Could not start your order. Please try again.' }, 500); }
    }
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
    // Initiation failed — release the claimed voucher and mark the order failed.
    if (needsClaim) await releaseCoupon(env.DB, couponCode);
    try { if (env.DB) await markPhonePePaid(env.DB, merchantOrderId, 'failed'); } catch {}
    return json({ error: d?.message || d?.code || 'PhonePe initiation failed.', detail: d }, 502);
  } catch (e: any) {
    if (needsClaim) await releaseCoupon(env.DB, couponCode);
    try { if (env.DB) await markPhonePePaid(env.DB, merchantOrderId, 'failed'); } catch {}
    return json({ error: 'Could not reach PhonePe: ' + (e?.message || e) }, 502);
  }
};
function json(o: any, status = 200) { return new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } }); }
