/*
 * Owner profile: account details, team (staff management), login security and log out in one place.
 * Owner only. Staff have their own small "My account" page.
 */
const express = require('express');
const bcrypt = require('bcryptjs');

const User = require('../models/User');
const Staff = require('../models/Staff');
const StaffActivity = require('../models/StaffActivity');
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

async function renderProfile(req, res, status, extra) {
  const user = req.user;
  const tenant = user.tenant || {};
  const tenantId = tenant._id;
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const [staffTotal, staffActive, weekActions, recent] = await Promise.all([
    Staff.countDocuments({ tenant: tenantId }),
    Staff.countDocuments({ tenant: tenantId, active: true }),
    StaffActivity.countDocuments({ tenant: tenantId, createdAt: { $gte: weekAgo }, action: { $nin: ['login', 'denied'] } }),
    StaffActivity.find({ tenant: tenantId }).sort({ createdAt: -1 }).limit(3).lean()
  ]);

  res.status(status).render(
    'profile',
    Object.assign(
      {
        title: 'Profile',
        owner: { name: user.name || '', email: user.email || '', verified: Boolean(user.emailVerified), joined: user.createdAt || null },
        turf: { name: tenant.name || '', slug: tenant.slug || tenant.subdomain || '', plan: tenant.plan || '', status: tenant.status || '' },
        team: { total: staffTotal, active: staffActive, weekActions, recent },
        notice: pullNotice(req),
        error: null
      },
      extra
    )
  );
}

router.get('/', asyncHandler((req, res) => renderProfile(req, res, 200, {})));

router.post(
  '/password',
  asyncHandler(async (req, res) => {
    const fail = (error) => renderProfile(req, res, 400, { error, notice: '' });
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
    res.redirect('/dashboard/profile');
  })
);

module.exports = router;