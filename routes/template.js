/*
 * Website template: the owner picks how the public website is laid out.
 *   classic - the normal page
 *   app     - the same content laid out like a mobile app (tabs along the bottom, profile at the top)
 * Lives at /dashboard/template (POST only). The choice is saved on its own, apart from the settings form.
 */
const express = require('express');

const Tenant = require('../models/Tenant');

const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

router.use(requireAuth, requireOwner);

const NAMES = { classic: 'Classic', app: 'App' };

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const tenant = await Tenant.findById(req.user.tenant._id);
    if (!tenant) return res.redirect('/dashboard');

    const choice = String(req.body.template || '');
    if (!NAMES[choice]) {
      req.session.flash = 'Pick one of the templates first.';
      return res.redirect('/dashboard/website#/appearance');
    }

    if ((tenant.template || 'classic') === choice) {
      req.session.flash = `Your website already uses the ${NAMES[choice]} template.`;
    } else {
      tenant.template = choice;
      await tenant.save();
      req.session.flash = `Your website now uses the ${NAMES[choice]} template. Open it to see how it looks.`;
    }

    res.redirect('/dashboard/website#/appearance');
  })
);

module.exports = router;