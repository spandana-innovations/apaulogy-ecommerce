/** Thin D1 helpers for orders. Catalogue is served statically from JSON;
 *  D1 holds orders, customers and (imported) history. */

export interface CartLine {
  slug: string;
  name: string;
  variant?: string;
  quantity: number;
  /** unit price in paise */
  price: number;
}

export interface Address {
  name?: string;
  email?: string;
  phone?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
}

export interface CreateOrderInput {
  email: string;
  phone?: string;
  items: CartLine[];
  subtotal: number;
  shipping: number;
  total: number;
  billing?: Address;
  shipping_address?: Address;
  razorpay_order_id?: string | null;
  phonepe_order_id?: string | null;
  delivery_method?: string;
  payment_method?: string; // 'razorpay' | 'phonepe' | 'bank'
}

function orderNumber(): string {
  // Human-friendly time part + a short random suffix. The suffix prevents
  // same-second collisions and the ~11.5-day wrap-around of the 6-digit time
  // part from re-using a number — order_number is UNIQUE, so a clash would
  // otherwise make the order insert fail AFTER the customer has paid.
  const n = Math.floor(Date.now() / 1000) % 1000000;
  const rand = Math.random().toString(36).slice(2, 4).toUpperCase();
  return `APG-${n}-${rand}`;
}

export async function createPendingOrder(
  db: D1Database,
  input: CreateOrderInput,
): Promise<{ id: number; orderNumber: string }> {
  const notes = [input.payment_method ? `payment_method:${input.payment_method}` : '', input.delivery_method ? `delivery:${input.delivery_method}` : ''].filter(Boolean).join(' ') || null;
  const insertOrder = (num: string) => db
    .prepare(
      `INSERT INTO orders
        (order_number, email, phone, status, currency, subtotal, shipping, total,
         billing_json, shipping_json, razorpay_order_id, phonepe_order_id, notes, source)
       VALUES (?, ?, ?, 'pending', 'INR', ?, ?, ?, ?, ?, ?, ?, ?, 'web')`,
    )
    .bind(
      num,
      input.email,
      input.phone ?? null,
      input.subtotal,
      input.shipping,
      input.total,
      input.billing ? JSON.stringify(input.billing) : null,
      input.shipping_address ? JSON.stringify(input.shipping_address) : null,
      input.razorpay_order_id ?? null,
      input.phonepe_order_id ?? null,
      notes,
    )
    .run();

  // Retry on the (rare) UNIQUE(order_number) clash with a fresh number.
  let number = orderNumber();
  let res: any;
  for (let attempt = 0; ; attempt++) {
    try { res = await insertOrder(number); break; }
    catch (e) { if (attempt >= 5) throw e; number = orderNumber(); }
  }

  const orderId = Number(res.meta.last_row_id);

  const stmts = input.items.map((it) =>
    db
      .prepare(
        `INSERT INTO order_items
          (order_number, slug, name, variant, price, quantity)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        number,
        it.slug,
        it.name,
        it.variant ?? null,
        it.price,
        it.quantity,
      ),
  );
  if (stmts.length) await db.batch(stmts);
  return { id: orderId, orderNumber: number };
}

export async function markOrderPaid(
  db: D1Database,
  razorpayOrderId: string,
  razorpayPaymentId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE orders
         SET status = 'processing', razorpay_payment_id = ?, updated_at = datetime('now')
       WHERE razorpay_order_id = ? AND status = 'pending'`,
    )
    .bind(razorpayPaymentId, razorpayOrderId)
    .run();
}

export async function markPhonePePaid(db: D1Database, phonepeOrderId: string, status: 'paid' | 'failed'): Promise<void> {
  await db.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE phonepe_order_id = ? AND status = 'pending'`).bind(status, phonepeOrderId).run();
}

/** Record a webhook event id; returns false if already seen (idempotency). */
export async function recordEventOnce(
  db: D1Database,
  eventId: string,
  eventType: string,
  payload: string,
): Promise<boolean> {
  try {
    await db
      .prepare(
        `INSERT INTO payment_events (event_id, event_type, payload) VALUES (?, ?, ?)`,
      )
      .bind(eventId, eventType, payload)
      .run();
    return true;
  } catch {
    return false; // UNIQUE violation -> duplicate delivery
  }
}
