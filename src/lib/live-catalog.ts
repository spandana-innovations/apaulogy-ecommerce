/**
 * Live catalogue = the static catalogue (catalog.json) with the admin's
 * product_overrides merged on top, read at request time. This is what makes
 * admin price / sale / visibility / content edits show up on the storefront,
 * in the admin product list, and in the price charged at checkout — without a
 * redeploy.
 *
 * Field-level rule: an override field is applied only when it is non-null
 * (NULL means "inherit from the base catalogue"). `active = 0` hides a product.
 * Everything is fail-safe: if the DB is unavailable the base catalogue is used.
 */
import {
  getProduct as baseGetProduct,
  getProducts as baseGetProducts,
  getProductsByCategory as baseGetProductsByCategory,
  getRelatedProducts as baseGetRelated,
  type Product,
} from './catalog';
import { listProductOverridesFull } from './admin-data';

type Env = Record<string, any>;
type OvMap = Record<string, any>;

/** Is this product visible in the store? (override active=0 hides it) */
export function isActive(ov: any): boolean {
  return !ov || ov.active == null || Number(ov.active) !== 0;
}

/** Merge one override row onto a base product, returning a new object. */
export function applyProductOverride(p: Product, ov: any): Product {
  if (!ov) return p;
  const m: Product = { ...p };
  if (ov.title) m.name = String(ov.title);
  if (ov.price != null) m.price = Number(ov.price);
  if (ov.price_max != null) m.price_max = Number(ov.price_max);
  if (ov.sale_price != null) m.sale_price = Number(ov.sale_price);
  if (ov.featured != null) m.featured = Number(ov.featured) === 1;
  if (ov.short_html) m.short_html = String(ov.short_html);
  if (ov.description_html) m.description_html = String(ov.description_html);
  if (ov.weight != null) m.weight = String(ov.weight);
  if (ov.images_json) {
    try {
      const imgs = JSON.parse(ov.images_json);
      if (Array.isArray(imgs) && imgs.length) {
        m.images = imgs.map((x: any) => (typeof x === 'string' ? { url: x } : x)).filter((x: any) => x && x.url);
      }
    } catch { /* keep base images */ }
  }
  if (ov.variations_json) {
    try {
      const v = JSON.parse(ov.variations_json);
      if (Array.isArray(v)) m.variations = v;
    } catch { /* keep base variations */ }
  }
  return m;
}

async function overrides(env: Env): Promise<OvMap> {
  try { return await listProductOverridesFull(env); } catch { return {}; }
}

/** All in-store products with overrides applied; hidden (active=0) removed. */
export async function liveProducts(env: Env): Promise<Product[]> {
  const ov = await overrides(env);
  return baseGetProducts()
    .filter((p) => isActive(ov[p.slug]))
    .map((p) => applyProductOverride(p, ov[p.slug]));
}

/** Load the whole override map once (for callers merging many items per request). */
export async function loadOverrides(env: Env): Promise<OvMap> { return overrides(env); }

/** Merge from a preloaded override map (sync). null if missing or hidden. */
export function liveProductFromMap(ovMap: OvMap, slug: string): Product | null {
  const base = baseGetProduct(slug);
  if (!base) return null;
  const ov = ovMap[slug];
  if (!isActive(ov)) return null;
  return applyProductOverride(base, ov);
}

/** One product with overrides applied, or null if it doesn't exist or is hidden. */
export async function liveProduct(env: Env, slug: string): Promise<Product | null> {
  const base = baseGetProduct(slug);
  if (!base) return null;
  const ov = (await overrides(env))[slug];
  if (!isActive(ov)) return null;
  return applyProductOverride(base, ov);
}

/**
 * One product for CHECKOUT: overrides applied, returned even when it's the
 * (active) product; null when it doesn't exist or has been hidden (can't buy a
 * hidden item). Keeps a single source of truth for the charged price.
 */
export async function liveProductForSale(env: Env, slug: string): Promise<Product | null> {
  return liveProduct(env, slug);
}

/** Products in a category (incl. sub-categories), overrides applied, hidden removed. */
export async function liveProductsByCategory(env: Env, slug: string): Promise<Product[]> {
  const ov = await overrides(env);
  return baseGetProductsByCategory(slug)
    .filter((p) => isActive(ov[p.slug]))
    .map((p) => applyProductOverride(p, ov[p.slug]));
}

/** Related products with overrides applied, hidden removed. */
export async function liveRelatedProducts(env: Env, product: Product, limit = 4): Promise<Product[]> {
  const ov = await overrides(env);
  return baseGetRelated(product, limit + 4)
    .filter((p) => isActive(ov[p.slug]))
    .map((p) => applyProductOverride(p, ov[p.slug]))
    .slice(0, limit);
}

/** Featured products (overrides applied) for the home page. */
export async function liveFeaturedProducts(env: Env, limit = 8): Promise<Product[]> {
  const all = await liveProducts(env);
  const flagged = all.filter((p) => p.featured);
  if (flagged.length >= limit) return flagged.slice(0, limit);
  const picked = [...flagged];
  for (const p of all) {
    if (picked.includes(p)) continue;
    if (p.images.length >= 2) picked.push(p);
    if (picked.length >= limit) break;
  }
  return picked.slice(0, limit);
}
