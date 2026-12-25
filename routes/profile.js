/*
 * Owner profile: a short list (Staff management, Login and security, Manage account) and Log out.
 *   /dashboard/profile            the list
 *   /dashboard/profile/security   login email and change password
 *   /dashboard/profile/account    turf, plan and website details
 * Owner only. Staff have their own small "My account" page.
 */
const express = require('express');
const bcrypt = require('bcryptjs');

const User = require('../models/User');
const Staff = require('../models/Staff');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

router.use(requireAuth, requireOwner, (req, res, next) => {
  if (req.session.staffId) {
    return res.status(403).render('error', { title: 'No access', message: 'Only the owner can open the profile.' });
  }
  next();
});

const pullNotice = (req) => {
  const n = req.session.profileNotice || '';
  delete req.session.profileNotice;
  return n;
};

const ownerOf = (user) => ({ name: user.name || '', email: user.email || '', verified: Boolean(user.emailVerified), joined: user.createdAt || null });

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const staffTotal = await Staff.countDocuments({ tenant: req.user.tenant._id });
    res.render('profile', { title: 'Profile', owner: ownerOf(req.user), staffTotal });
  })
);

router.get('/security', (req, res) => {
  res.render('profile-security', { title: 'Login and security', owner: ownerOf(req.user), notice: pullNotice(req), error: null });
});

router.get('/account', (req, res) => {
  const tenant = req.user.tenant || {};
  res.render('profile-account', {
    title: 'Manage account',
    owner: ownerOf(req.user),
    turf: { name: tenant.name || '', slug: tenant.slug || tenant.subdomain || '', plan: tenant.plan || '', status: tenant.status || '' }
  });
});

router.post(
  '/password',
  asyncHandler(async (req, res) => {
    const fail = (error) => res.status(400).render('profile-security', { title: 'Login and security', owner: ownerOf(req.user), notice: '', error });
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');

    const user = await User.findById(req.user._id).select('+passwordHash');
    if (!user || !(await bcrypt.compare(current, user.passwordHash || ''))) return fail('Your current password is not correct.');
    if (next.length < 8) return fail('Use at least 8 characters for the new password.');
    if (next.length > 72) return fail('The new password is too long. Use 72 characters or fewer.');
    if (next !== String(req.body.confirmPassword || '')) return fail('The two new passwords do not match.');
    if (next === current) return fail('Choose a password that is different from the current one.');

    user.passwordHash = await bcrypt.hash(next, 12);
    await user.save();

    req.session.profileNotice = 'Your password was changed.';
    res.redirect('/dashboard/profile/security');
  })
);

module.exports = router;