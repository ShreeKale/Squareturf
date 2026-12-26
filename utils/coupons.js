/*
 * Coupon rules in one place, used by the booking route, the "apply coupon" check and the owner pages.
 *
 * Usage counting needs no change to the Booking model: every booking request that used a coupon leaves
 * a CouponRedemption row, and that row stops counting once all of its bookings are cancelled or expired,
 * so a cancelled booking gives the coupon use back.
 */
const Coupon = require('../models/Coupon');
const Redemption = require('../models/CouponRedemption');
const Booking = require('../models/Booking');
const { getLocalDateString, normalizePhone } = require('./helpers');

const FREED = ['cancelled', 'expired'];

const normalizeCode = (value) => String(value || '').toUpperCase().replace(/\s+/g, '');
const isValidCode = (code) => /^[A-Z0-9-]{3,20}$/.test(code);
const phoneKey = (value) => normalizePhone(value) || String(value || '').replace(/\D/g, '');
const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');

const prettyDate = (ymd) => {
  const [y, m, d] = String(ymd).split('-').map(Number);
  if (!y) return '';
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

/* "20% off, up to ₹200" or "₹100 off" */
const discountText = (c) =>
  c.type === 'percent'
    ? `${c.value}% off${c.maxDiscount > 0 ? `, up to ${rupees(c.maxDiscount)}` : ''}`
    : `${rupees(c.value)} off`;

/* Short conditions line: "Min booking ₹500 · Valid till 31 Jan 2027" */
const conditionParts = (c) => {
  const parts = [];
  if (c.minAmount > 0) parts.push(`Min booking ${rupees(c.minAmount)}`);
  if (c.validFrom) parts.push(`From ${prettyDate(c.validFrom)}`);
  if (c.expiresAt) parts.push(`Valid till ${prettyDate(c.expiresAt)}`);
  if (c.perCustomerLimit > 0) parts.push(`${c.perCustomerLimit} per customer`);
  return parts;
};

/* Whole rupees, never more than the subtotal */
function discountFor(coupon, subtotal) {
  let discount = coupon.type === 'percent' ? Math.floor((subtotal * coupon.value) / 100) : Math.floor(coupon.value);
  if (coupon.type === 'percent' && coupon.maxDiscount > 0) discount = Math.min(discount, coupon.maxDiscount);
  return Math.max(0, Math.min(discount, Math.floor(subtotal)));
}

/* Spreads the discount over the hours in proportion to their price. The remainder lands on the last hour. */
function splitDiscount(prices, discount) {
  const total = prices.reduce((a, b) => a + b, 0);
  if (!total || discount <= 0) return prices.slice();
  let left = discount;
  return prices.map((price, i) => {
    const share = i === prices.length - 1 ? left : Math.min(left, Math.floor((discount * price) / total));
    left -= share;
    return Math.max(0, price - share);
  });
}

/* Live uses of a coupon: total and per phone number */
async function usageOf(tenantId, couponId) {
  const rows = await Redemption.find({ tenant: tenantId, coupon: couponId }).sort({ createdAt: 1, _id: 1 }).lean();
  if (!rows.length) return { rows: [], live: [] };

  const codes = [...new Set(rows.map((r) => r.bookingCode).filter(Boolean))];
  const bookings = codes.length
    ? await Booking.find({ tenant: tenantId, bookingCode: { $in: codes } }).select('bookingCode status').lean()
    : [];
  const byCode = {};
  bookings.forEach((b) => (byCode[b.bookingCode] = byCode[b.bookingCode] || []).push(b.status));

  const live = rows.filter((r) => {
    const statuses = byCode[r.bookingCode];
    return !statuses || statuses.some((s) => !FREED.includes(s)); // no bookings yet = still being created
  });
  return { rows, live };
}

/* Counts of live uses for a whole list of coupons, for the owner list page */
async function usageCounts(tenantId, coupons) {
  const out = {};
  for (const c of coupons) out[String(c._id)] = (await usageOf(tenantId, c._id)).live.length;
  return out;
}

const statusOf = (c, used, today = getLocalDateString()) => {
  if (!c.active) return { key: 'paused', label: 'Paused' };
  if (c.expiresAt && c.expiresAt < today) return { key: 'expired', label: 'Expired' };
  if (c.validFrom && c.validFrom > today) return { key: 'scheduled', label: 'Scheduled' };
  if (c.usageLimit > 0 && used >= c.usageLimit) return { key: 'used', label: 'Used up' };
  return { key: 'active', label: 'Active' };
};

/*
 * Can this code be used for this booking? Returns { ok: true, coupon, discount } or { ok: false, message }.
 * "phone" may be empty while the customer is still choosing slots. Then only the per-customer check is skipped.
 */
async function check(tenant, rawCode, { subtotal, phone = '', today = getLocalDateString() } = {}) {
  const code = normalizeCode(rawCode);
  if (!code) return { ok: false, message: 'Enter a coupon code.' };

  const coupon = isValidCode(code) ? await Coupon.findOne({ tenant: tenant._id, code }).lean() : null;
  if (!coupon || !coupon.active) return { ok: false, message: 'That coupon code is not valid.' };

  if (coupon.validFrom && coupon.validFrom > today) {
    return { ok: false, message: `This coupon is valid from ${prettyDate(coupon.validFrom)}.` };
  }
  if (coupon.expiresAt && coupon.expiresAt < today) return { ok: false, message: 'This coupon has expired.' };

  if (coupon.minAmount > 0 && subtotal < coupon.minAmount) {
    return { ok: false, message: `Add ${rupees(coupon.minAmount - subtotal)} more. This coupon needs a booking of at least ${rupees(coupon.minAmount)}.` };
  }

  if (coupon.usageLimit > 0 || (coupon.perCustomerLimit > 0 && phone)) {
    const { live } = await usageOf(tenant._id, coupon._id);
    if (coupon.usageLimit > 0 && live.length >= coupon.usageLimit) {
      return { ok: false, message: 'This coupon has been fully used.' };
    }
    if (coupon.perCustomerLimit > 0 && phone) {
      const mine = live.filter((r) => phoneKey(r.phone) === phoneKey(phone)).length;
      if (mine >= coupon.perCustomerLimit) {
        return { ok: false, message: coupon.perCustomerLimit === 1 ? 'You have already used this coupon.' : 'You have used this coupon the most times allowed.' };
      }
    }
  }

  const discount = discountFor(coupon, subtotal);
  if (discount <= 0) return { ok: false, message: 'This coupon gives no discount on this booking.' };

  return { ok: true, coupon, discount };
}

/*
 * Takes the use before the bookings are saved. Two customers can pass check() at the same moment for the
 * last remaining use, so after saving our row we look at our place in line and give it back if we are over.
 */
async function reserve(tenant, coupon, { phone, subtotal, discount, bookingCode }) {
  const row = await Redemption.create({
    tenant: tenant._id,
    coupon: coupon._id,
    code: coupon.code,
    bookingCode,
    phone: phoneKey(phone),
    subtotal,
    discount
  });

  const { live } = await usageOf(tenant._id, coupon._id);
  const order = live.map((r) => String(r._id));
  const place = order.indexOf(String(row._id));

  if (coupon.usageLimit > 0 && place >= coupon.usageLimit) {
    await Redemption.deleteOne({ _id: row._id });
    return { ok: false, message: 'This coupon has just been fully used.' };
  }
  if (coupon.perCustomerLimit > 0) {
    const sameOwner = live.filter((r) => phoneKey(r.phone) === phoneKey(phone)).map((r) => String(r._id));
    if (sameOwner.indexOf(String(row._id)) >= coupon.perCustomerLimit) {
      await Redemption.deleteOne({ _id: row._id });
      return { ok: false, message: 'You have already used this coupon.' };
    }
  }
  return { ok: true, id: row._id };
}

const release = (id) => Redemption.deleteOne({ _id: id }).catch(() => {});

/* Coupons the owner chose to show on the website that can be used right now */
async function publicOffers(tenant) {
  const today = getLocalDateString();
  const list = await Coupon.find({ tenant: tenant._id, active: true, showOnWebsite: true }).sort({ createdAt: -1 }).limit(12).lean();
  const out = [];
  for (const c of list) {
    if (c.expiresAt && c.expiresAt < today) continue;
    const used = c.usageLimit > 0 ? (await usageOf(tenant._id, c._id)).live.length : 0;
    if (c.usageLimit > 0 && used >= c.usageLimit) continue;
    out.push({
      code: c.code,
      title: c.title || discountText(c),
      description: c.description || '',
      text: discountText(c),
      conditions: conditionParts(c),
      scheduled: Boolean(c.validFrom && c.validFrom > today),
      left: c.usageLimit > 0 ? c.usageLimit - used : null
    });
  }
  return out;
}

module.exports = {
  normalizeCode, isValidCode, phoneKey, discountFor, splitDiscount, check, reserve, release,
  usageOf, usageCounts, statusOf, discountText, conditionParts, publicOffers, prettyDate, rupees
};