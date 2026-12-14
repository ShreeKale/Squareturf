/*
 * Reviews: the owner decides whether the Reviews section shows on the website, and can hide or delete
 * single reviews. Lives at /dashboard/reviews.
 */
const express = require('express');
const mongoose = require('mongoose');

const Tenant = require('../models/Tenant');
const Review = require('../models/Review');

const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

router.use(requireAuth, requireOwner);

const MAX_LISTED = 200;

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenant = req.user.tenant;
    const reviews = await Review.find({ tenant: tenant._id }).sort({ createdAt: -1 }).limit(MAX_LISTED).lean();

    const shown = reviews.filter((r) => !r.hidden);
    const average = shown.length ? Math.round((shown.reduce((sum, r) => sum + r.rating, 0) / shown.length) * 10) / 10 : 0;

    res.render('reviews', {
      title: 'Reviews',
      tenant,
      sectionOn: tenant.showReviews !== false,
      reviews,
      stats: { total: reviews.length, shown: shown.length, hidden: reviews.length - shown.length, average }
    });
  })
);

/* Show or hide the whole Reviews section on the website (the reviews themselves are kept) */
router.post(
  '/section',
  asyncHandler(async (req, res) => {
    const tenant = await Tenant.findById(req.user.tenant._id);
    if (!tenant) return res.redirect('/dashboard');

    tenant.showReviews = ['true', 'on', '1'].includes(String(req.body.show));
    await tenant.save();

    req.session.flash = tenant.showReviews
      ? 'The Reviews section is now showing on your website.'
      : 'The Reviews section is now hidden. Your reviews are kept, and customers cannot add new ones while it is hidden.';
    res.redirect('/dashboard/reviews');
  })
);

/* Hide one review from the website, or show it again. It still counts for nothing while hidden. */
router.post(
  '/:id/hide',
  asyncHandler(async (req, res) => {
    const hide = ['true', 'on', '1'].includes(String(req.body.hidden));
    const review = mongoose.isValidObjectId(req.params.id)
      ? await Review.findOneAndUpdate({ _id: req.params.id, tenant: req.user.tenant._id }, { $set: { hidden: hide } })
      : null;

    req.session.flash = review ? (hide ? 'Review hidden from your website.' : 'Review is showing on your website again.') : 'That review was not found.';
    res.redirect('/dashboard/reviews');
  })
);

/* Delete one review for good. The customer can write a new one later. */
router.post(
  '/:id/delete',
  asyncHandler(async (req, res) => {
    const review = mongoose.isValidObjectId(req.params.id)
      ? await Review.findOneAndDelete({ _id: req.params.id, tenant: req.user.tenant._id })
      : null;

    req.session.flash = review ? 'Review deleted.' : 'That review was not found.';
    res.redirect('/dashboard/reviews');
  })
);

module.exports = router;