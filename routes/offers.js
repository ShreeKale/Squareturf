/*
 * Offers & coupons (owner only; staff are turned away by the staff gate).
 *   /dashboard/offers              list
 *   /dashboard/offers/new          create
 *   /dashboard/offers/:id/edit     edit (the code itself cannot change)
 *   POST .../:id/toggle            pause or activate
 *   POST .../:id/delete            delete (use history is kept)
 */
const express = require('express');
const mongoose = require('mongoose');

const Coupon = require('../models/Coupon');
const coupons = require('../utils/coupons');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler, getLocalDateString, isValidDateString } = require('../utils/helpers');

const router = express.Router();
router.use(requireAuth, requireOwner);

const pullNotice = (req) => {
  const n = req.session.offerNotice || '';
  delete req.session.offerNotice;
  return n;
};

const blank = {
  code: '', title: '', description: '', type: 'percent', value: '', maxDiscount: '', minAmount: '',
  validFrom: '', expiresAt: '', usageLimit: '', perCustomerLimit: '', active: true, showOnWebsite: true
};

const toForm = (c) => ({
  code: c.code, title: c.title || '', description: c.description || '', type: c.type, value: c.value,
  maxDiscount: c.maxDiscount || '', minAmount: c.minAmount || '', validFrom: c.validFrom || '', expiresAt: c.expiresAt || '',
  usageLimit: c.usageLimit || '', perCustomerLimit: c.perCustomerLimit || '', active: c.active, showOnWebsite: c.showOnWebsite
});

/* Whole number >= min, or null when the field is blank */
const wholeNumber = (raw) => {
  const text = String(raw === undefined ? '' : raw).trim();
  if (text === '') return { blank: true };
  if (!/^\d{1,7}$/.test(text)) return { bad: true };
  return { n: Number(text) };
};

/* Reads and checks the form. Returns { values, data, error } */
function readForm(body, { editing, existingCode }) {
  const values = {
    code: editing ? existingCode : coupons.normalizeCode(body.code),
    title: String(body.title || '').trim().slice(0, 60),
    description: String(body.description || '').trim().slice(0, 140),
    type: body.type === 'fixed' ? 'fixed' : 'percent',
    value: String(body.value || '').trim(),
    maxDiscount: String(body.maxDiscount || '').trim(),
    minAmount: String(body.minAmount || '').trim(),
    validFrom: String(body.validFrom || '').trim(),
    expiresAt: String(body.expiresAt || '').trim(),
    usageLimit: String(body.usageLimit || '').trim(),
    perCustomerLimit: String(body.perCustomerLimit || '').trim(),
    active: body.active === 'on',
    showOnWebsite: body.showOnWebsite === 'on'
  };
  const fail = (error) => ({ values, error });

  if (!editing && !coupons.isValidCode(values.code)) {
    return fail('The code must be 3 to 20 letters, numbers or dashes, for example WEEKDAY20.');
  }

  const value = wholeNumber(values.value);
  if (value.blank || value.bad || value.n < 1) return fail('Enter the discount as a whole number, 1 or more.');
  if (values.type === 'percent' && value.n > 100) return fail('A percentage discount cannot be more than 100.');

  const max = wholeNumber(values.maxDiscount);
  const min = wholeNumber(values.minAmount);
  const total = wholeNumber(values.usageLimit);
  const each = wholeNumber(values.perCustomerLimit);
  if (max.bad) return fail('The maximum discount must be a whole number of rupees.');
  if (min.bad) return fail('The minimum booking amount must be a whole number of rupees.');
  if (total.bad) return fail('The usage limit must be a whole number.');
  if (each.bad) return fail('The per-customer limit must be a whole number.');

  if (values.validFrom && !isValidDateString(values.validFrom)) return fail('Choose a valid start date.');
  if (values.expiresAt && !isValidDateString(values.expiresAt)) return fail('Choose a valid expiry date.');
  if (values.validFrom && values.expiresAt && values.expiresAt < values.validFrom) {
    return fail('The expiry date cannot be before the start date.');
  }
  if (!editing && values.expiresAt && values.expiresAt < getLocalDateString()) {
    return fail('That expiry date has already passed.');
  }

  return {
    values,
    data: {
      title: values.title,
      description: values.description,
      type: values.type,
      value: value.n,
      maxDiscount: values.type === 'percent' && !max.blank ? max.n : 0,
      minAmount: min.blank ? 0 : min.n,
      validFrom: values.validFrom,
      expiresAt: values.expiresAt,
      usageLimit: total.blank ? 0 : total.n,
      perCustomerLimit: each.blank ? 0 : each.n,
      active: values.active,
      showOnWebsite: values.showOnWebsite
    }
  };
}

const findOwn = (req) =>
  mongoose.isValidObjectId(req.params.id)
    ? Coupon.findOne({ _id: req.params.id, tenant: req.user.tenant._id })
    : null;

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = req.user.tenant._id;
    const list = await Coupon.find({ tenant: tenantId }).sort({ createdAt: -1 }).lean();
    const today = getLocalDateString();

    let uses = 0;
    let given = 0;
    const items = [];
    for (const c of list) {
      const { live } = await coupons.usageOf(tenantId, c._id);
      const status = coupons.statusOf(c, live.length, today);
      uses += live.length;
      given += live.reduce((sum, r) => sum + (r.discount || 0), 0);
      items.push({
        ...c,
        id: String(c._id),
        used: live.length,
        status,
        text: coupons.discountText(c),
        conditions: coupons.conditionParts(c)
      });
    }

    res.render('offers', {
      title: 'Offers',
      items,
      stats: { total: items.length, active: items.filter((i) => i.status.key === 'active').length, uses, given },
      notice: pullNotice(req),
      rupees: coupons.rupees,
      slug: req.user.tenant.slug
    });
  })
);

router.get('/new', (req, res) => {
  res.render('offer-form', { title: 'New offer', coupon: null, values: blank, error: '', uses: null, recent: [], rupees: coupons.rupees });
});

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const { values, data, error } = readForm(req.body, { editing: false });
    const show = (message, status = 400) =>
      res.status(status).render('offer-form', { title: 'New offer', coupon: null, values, error: message, uses: null, recent: [], rupees: coupons.rupees });
    if (error) return show(error);

    try {
      await Coupon.create({ tenant: req.user.tenant._id, code: values.code, ...data });
    } catch (e) {
      if (e.code === 11000) return show(`You already have a coupon called ${values.code}. Choose another code.`, 409);
      throw e;
    }
    req.session.offerNotice = `Offer ${values.code} created.`;
    res.redirect('/dashboard/offers');
  })
);

router.get(
  '/:id/edit',
  asyncHandler(async (req, res) => {
    const coupon = await findOwn(req);
    if (!coupon) return res.redirect('/dashboard/offers');

    const { rows, live } = await coupons.usageOf(req.user.tenant._id, coupon._id);
    const liveIds = new Set(live.map((r) => String(r._id)));
    res.render('offer-form', {
      title: 'Edit offer',
      coupon: coupon.toObject ? coupon.toObject() : coupon,
      values: toForm(coupon),
      error: '',
      uses: { total: live.length, given: live.reduce((s, r) => s + (r.discount || 0), 0) },
      recent: rows.slice(-10).reverse().map((r) => ({ ...r, counted: liveIds.has(String(r._id)) })),
      rupees: coupons.rupees
    });
  })
);

router.post(
  '/:id',
  asyncHandler(async (req, res) => {
    const coupon = await findOwn(req);
    if (!coupon) return res.redirect('/dashboard/offers');

    const { values, data, error } = readForm(req.body, { editing: true, existingCode: coupon.code });
    if (error) {
      const { rows, live } = await coupons.usageOf(req.user.tenant._id, coupon._id);
      const liveIds = new Set(live.map((r) => String(r._id)));
      return res.status(400).render('offer-form', {
        title: 'Edit offer', coupon: coupon.toObject ? coupon.toObject() : coupon, values, error,
        uses: { total: live.length, given: live.reduce((s, r) => s + (r.discount || 0), 0) },
        recent: rows.slice(-10).reverse().map((r) => ({ ...r, counted: liveIds.has(String(r._id)) })),
        rupees: coupons.rupees
      });
    }

    Object.assign(coupon, data);
    await coupon.save();
    req.session.offerNotice = `Offer ${coupon.code} saved.`;
    res.redirect('/dashboard/offers');
  })
);

router.post(
  '/:id/toggle',
  asyncHandler(async (req, res) => {
    const coupon = await findOwn(req);
    if (coupon) {
      coupon.active = !coupon.active;
      await coupon.save();
      req.session.offerNotice = `Offer ${coupon.code} is now ${coupon.active ? 'active' : 'paused'}.`;
    }
    res.redirect('/dashboard/offers');
  })
);

router.post(
  '/:id/delete',
  asyncHandler(async (req, res) => {
    const coupon = await findOwn(req);
    if (coupon) {
      await Coupon.deleteOne({ _id: coupon._id });
      req.session.offerNotice = `Offer ${coupon.code} deleted.`;
    }
    res.redirect('/dashboard/offers');
  })
);

module.exports = router;