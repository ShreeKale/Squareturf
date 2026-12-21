/*
 * Floating WhatsApp button: the owner switches it on or off from Website settings.
 * Lives at /dashboard/chat-button (POST only).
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

    tenant.showWhatsappButton = ['true', 'on', '1'].includes(String(req.body.show));
    await tenant.save();

    req.session.flash = tenant.showWhatsappButton
      ? 'The WhatsApp button is now showing on your website.'
      : 'The WhatsApp button is now hidden on your website.';
    res.redirect('/dashboard/website#/whatsapp');
  })
);

module.exports = router;