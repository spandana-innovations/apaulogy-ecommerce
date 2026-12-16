-- aPaulogy gift vouchers (redeemable only at website checkout).
-- Run this in the Turso shell, the same way as db/migrations-admin.sql.
-- Safe to re-run: INSERT OR IGNORE will NOT reset a voucher that already exists
-- or has already been redeemed.
--
-- Terms (enforced in code):
--   * kind='voucher'  -> value is in whole rupees, applied against the WHOLE
--                        order (subtotal after discounts + shipping).
--   * max_uses = 1    -> one-time use; any unused balance is forfeited.
--   * ends            -> 1 year from the day this is run (date of issue).
--   * Redeemable only through the website checkout.
--
-- Codes use an unambiguous charset (no 0/O/1/I/L) and a 10-character random
-- secret (~8.2e14 combinations), so they can't be guessed or enumerated; the
-- coupon-validation endpoint is also rate-limited.

INSERT OR IGNORE INTO coupons (code, kind, value, min_order, active, uses, max_uses, ends)
VALUES ('APG-G3K-W3TTW-TU5BQ', 'voucher', 3000, 0, 1, 0, 1, date('now', '+1 year'));

INSERT OR IGNORE INTO coupons (code, kind, value, min_order, active, uses, max_uses, ends)
VALUES ('APG-G2K-HRBNP-QNZWQ', 'voucher', 2000, 0, 1, 0, 1, date('now', '+1 year'));

-- Verify:
--   SELECT code, kind, value, active, uses, max_uses, ends FROM coupons WHERE kind='voucher';
