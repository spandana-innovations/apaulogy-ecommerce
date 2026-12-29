import type { APIRoute } from 'astro';
import { getProduct, variantPrice } from '../../lib/catalog';
import { loadOverrides, liveProductFromMap } from '../../lib/live-catalog';
import { createRazorpayOrder } from '../../lib/razorpay';
import { createPendingOrder, markCouponUsed, type CartLine } from '../../lib/db';
import { activeDiscounts, getCoupon, computeDiscount, voucherDeduction } from '../../lib/discounts';
import { cartWeight, getRates, shippingFor } from '../../lib/shipping';
import { getSiteMode } from '../../lib/admin-data';
import { razorpayKeys } from '../../lib/payments';
import { verifySession, readCookie, ADMIN_COOKIE } from '../../lib/admin-auth';
import { notify } from '../../lib/notify';

export const prerender = false;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Fallback human reference when the database isn't wired up yet.
function fallbackRef(): string {
  return `APG-${Math.floor(Date.now() / 1000) % 1000000}`;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const _env0 = (locals as any)?.runtime?.env ?? {};
  // admin_no_order: signed-in admins cannot place orders
  if ((await getSiteMode(_env0)) === 'paused') {
    return new Response(JSON.stringify({ error: 'Orders are temporarily paused. Please check back soon.' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
  if (await verifySession(readCookie(request, ADMIN_COOKIE), _env0)) {
    return new Response(JSON.stringify({ error: 'Admin accounts cannot place orders. Please use a customer account.' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  }
  const env = locals?.runtime?.env ?? ({} as Record<string, any>);

  let body: {
    items?: { slug: string; qty: number; variant?: string }[];
    customer?: Record<string, string>;
    coupon?: string;
      };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid request.' }, 400);
  }

  const rawItems = body.items ?? [];
  const customer = body.customer ?? {};
  if (!rawItems.length) return json({ error: 'Your cart is empty.' }, 400);
  if (!customer.email || !customer.name) return json({ error: 'Name and email are required.' }, 400);

  // Recompute every price server-side from the trusted catalogue — never trust
  // client-supplied prices.
  const lines: CartLine[] = [];
  let subtotal = 0;
  const ovMap = await loadOverrides(env);                 // admin price/visibility overrides
  for (const it of rawItems) {
    const p = liveProductFromMap(ovMap, it.slug);          // merged price; null if hidden/missing
    if (!p) return json({ error: `Item not found: ${it.slug}` }, 400);
    if (p.stock_status === 'outofstock') return json({ error: `Sorry, "${p.name}" is sold out and has been removed — please update your cart.` }, 409);
    const qty = Math.max(1, Math.min(99, Math.floor(Number(it.qty) || 1)));
    const unit = variantPrice(p, it.variant);
    subtotal += unit * qty;
    lines.push({ slug: p.slug, name: p.name, variant: it.variant, quantity: qty, price: unit });
  }

  // Apply active discounts + optional coupon (server-side, from D1).
  const discountLines = lines.map((l, i) => ({
    slug: l.slug, price: l.price, quantity: l.quantity,
    category: getProduct(rawItems[i].slug)?.primary_category,
  }));
  const discs = await activeDiscounts(env);
  const coupon = body.coupon ? await getCoupon(env, body.coupon) : null;
  const { discount } = computeDiscount(discountLines, subtotal, discs, coupon);

  const deliveryMethod = 'standard';
  const zone = (customer.country && !/india/i.test(customer.country)) ? 'international' : 'domestic';
  const weight = cartWeight(rawItems.map((it) => ({ slug: it.slug, qty: it.qty })));
  const rates = await getRates(env, zone);
  // Shipping is always charged from the rate table — no free shipping, no Porter.
  const shipping = shippingFor(weight, rates);
  // A gift voucher (kind='voucher') applies against the WHOLE order — subtotal
  // after discounts PLUS shipping — capped at what's payable. A normal coupon's
  // reduction is already baked into `discount`.
  const grossTotal = Math.max(0, subtotal - discount) + shipping;
  const voucher = voucherDeduction(coupon, grossTotal);
  const total = grossTotal - voucher;
  const couponCode = coupon ? String(coupon.code).toUpperCase() : null;
  const discountTotal = Math.min(subtotal + shipping, discount + voucher); // money taken off, for the order record

  const address = {
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    line1: customer.line1,
    line2: customer.line2,
    city: customer.city,
    state: customer.state,
    postcode: customer.postcode,
    country: customer.country || 'India',
  };

  // ---- Fully covered by a gift voucher — place the order with NO gateway payment.
  if (total <= 0 && voucher > 0) {
    if (!env.DB) return json({ error: 'Voucher orders are temporarily unavailable. Please try again later.' }, 503);
    try {
      const rec = await createPendingOrder(env.DB, {
        email: customer.email, phone: customer.phone, items: lines,
        subtotal, shipping, discount: discountTotal, total: 0, coupon: couponCode,
        billing: address, shipping_address: address,
        delivery_method: deliveryMethod, payment_method: 'voucher', status: 'processing',
      });
      await markCouponUsed(env.DB, couponCode);
      try {
        await notify(env, 'order_confirmation', {
          order_number: rec.orderNumber, email: customer.email, phone: customer.phone,
          name: customer.name, billing: address, items: lines,
          subtotal, shipping, discount: discountTotal, total: 0, coupon: couponCode,
          payment_method: 'Gift voucher',
        });
      } catch (e) { console.error('voucher notify failed', e); }
      return json({ free: true, paid: true, amount: 0, order_number: rec.orderNumber,
        redirect: `/order-confirmed/?ref=${encodeURIComponent(rec.orderNumber)}` });
    } catch (err) {
      console.error('voucher order failed', err);
      return json({ error: 'Could not place your order. Please try again.' }, 500);
    }
  }


  // ---- Online payment via Razorpay. ----------------------------------------
  // Keys come from env (most secure) or fall back to admin Settings in D1.
  const rk = await razorpayKeys(env);
  const keyId = rk.keyId; const keySecret = rk.keySecret;
  if (!keyId || !keySecret) {
    return json({ error: 'Online payments are not configured yet. Please try again later.' }, 503);
  }
  const rzpEnv = { ...env, RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret };

  try {
    const receipt = `apg_${Date.now()}`;
    const rzpOrder = await createRazorpayOrder(rzpEnv, total, receipt, {
      email: customer.email,
      name: customer.name,
    });

    let orderNumber = fallbackRef();
    if (env.DB) {
      try {
        const rec = await createPendingOrder(env.DB, {
          email: customer.email,
          phone: customer.phone,
          items: lines,
          subtotal,
          shipping,
          discount: discountTotal,
          coupon: couponCode,
          delivery_method: deliveryMethod,
          total,
          billing: address,
          shipping_address: address,
          razorpay_order_id: rzpOrder.id,
          payment_method: 'razorpay',
        });
        orderNumber = rec.orderNumber;
      } catch (err) {
        console.error('order record failed', err);
      }
    }

    return json({
      key_id: keyId,
      order_id: rzpOrder.id,
      amount: total,
      currency: 'INR',
      order_number: orderNumber,
    });
  } catch (err) {
    console.error('checkout error', err);
    return json({ error: 'Could not start payment. Please try again.' }, 500);
  }
};
