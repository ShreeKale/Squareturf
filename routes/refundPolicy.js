/*
 * Refund policy: the owner edits it from the Bookings page. It shows on the turf website
 * (footer link "Refund policy"). Lives at /dashboard/refund-policy (POST only).
 */
const express = require('express');

const Tenant = require('../models/Tenant');

const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

router.use(requireAuth, requireOwner);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const tenant = await Tenant.findById(req.user.tenant._id);
    if (!tenant) return res.redirect('/dashboard');

    /* One rule per line; blank lines dropped; limited to what the model allows */
    const lines = String(req.body.refundPolicy || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    tenant.refundPolicy = lines.join('\n').slice(0, 1500);
    await tenant.save();

    req.session.flash = tenant.refundPolicy
      ? 'Refund policy saved. It now shows on your website.'
      : 'Refund policy cleared. Your website shows the standard policy.';
    res.redirect('/dashboard/bookings#refund-policy');
  })
);

module.exports = router;