/*
 * Staff management (owner only), plus the staff member's own password page.
 *   /dashboard/staff            team list
 *   /dashboard/staff/new        add a staff member
 *   /dashboard/staff/:id/edit   change access, disable, reset password, remove
 *   /dashboard/staff/activity   what staff have done
 *   /dashboard/staff/me         a staff member changes their own password
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const Staff = require('../models/Staff');
const StaffActivity = require('../models/StaffActivity');
const User = require('../models/User');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler, normalizePhone } = require('../utils/helpers');
const { PERMISSIONS, ROLES, roleLabel, cleanPermissions, detectRole } = require('../utils/staffAccess');

const router = express.Router();
const MAX_STAFF = 20;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.use(requireAuth);

/* ---------- A staff member's own password page ---------- */

router.get('/me', (req, res) => {
  if (!req.session.staffId) return res.redirect('/dashboard/staff');
  res.render('staff-me', { title: 'My account', error: null, done: req.query.done === '1' });
});

router.post(
  '/me',
  asyncHandler(async (req, res) => {
    if (!req.session.staffId) return res.redirect('/dashboard/staff');
    const staff = await Staff.findById(req.session.staffId);
    if (!staff) return res.redirect('/login');

    const fail = (error) => res.status(400).render('staff-me', { title: 'My account', error, done: false });
    const current = String(req.body.currentPassword || '');
    const next = String(req.body.newPassword || '');

    if (!(await bcrypt.compare(current, staff.passwordHash))) return fail('Your current password is not correct.');
    if (next.length < 8) return fail('Use at least 8 characters for the new password.');
    if (next.length > 72) return fail('The new password is too long. Use 72 characters or fewer.');
    if (next !== String(req.body.confirmPassword || '')) return fail('The two new passwords do not match.');

    staff.passwordHash = await bcrypt.hash(next, 12);
    staff.passwordChangedAt = new Date();
    await staff.save();
    req.session.staffAt = Date.now(); // keeps this device signed in, signs out the others
    res.redirect('/dashboard/staff/me?done=1');
  })
);

/* ---------- Owner only from here ---------- */

router.use(requireOwner, (req, res, next) => {
  if (req.session.staffId) {
    return res.status(403).render('error', { title: 'No access', message: 'Only the owner can manage staff.' });
  }
  next();
});

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ''));
const notice = (req) => { const n = req.session.staffNotice || ''; delete req.session.staffNotice; return n; };

async function findStaff(req) {
  if (!isId(req.params.id)) return null;
  return Staff.findOne({ _id: req.params.id, tenant: req.user.tenant._id });
}

const blankForm = () => ({ name: '', email: '', phone: '', role: 'frontdesk', permissions: ROLES.frontdesk.permissions.slice(), active: true });

const renderForm = (res, status, extra) =>
  res.status(status).render('staff-form', Object.assign({ title: 'Staff', PERMISSIONS, ROLES, error: null, member: null, notice: '', values: blankForm() }, extra));

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = req.user.tenant._id;
    const members = await Staff.find({ tenant: tenantId }).sort({ createdAt: 1 }).lean();

    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const counts = await StaffActivity.aggregate([
      { $match: { tenant: tenantId, createdAt: { $gte: since }, action: { $nin: ['login', 'denied'] } } },
      { $group: { _id: '$staff', n: { $sum: 1 }, last: { $max: '$createdAt' } } }
    ]);
    const byStaff = new Map(counts.map((c) => [String(c._id), c]));

    res.render('staff', {
      title: 'Staff',
      members: members.map((m) => ({ ...m, week: (byStaff.get(String(m._id)) || {}).n || 0 })),
      PERMISSIONS,
      roleLabel,
      limit: MAX_STAFF,
      notice: notice(req)
    });
  })
);

/* ---------- Activity ---------- */

const ACTION_GROUPS = {
  bookings: /^booking\./,
  payments: /^payment\./,
  blocks: /^block\./,
  logins: /^(login|account\.)/,
  denied: /^denied$/
};

router.get(
  '/activity',
  asyncHandler(async (req, res) => {
    const tenantId = req.user.tenant._id;
    const members = await Staff.find({ tenant: tenantId }).sort({ name: 1 }).select('name').lean();

    const staffFilter = isId(req.query.staff) ? String(req.query.staff) : '';
    const typeFilter = ACTION_GROUPS[req.query.type] ? req.query.type : '';
    const days = ['1', '7', '30', '0'].includes(String(req.query.days)) ? Number(req.query.days) : 7;

    const query = { tenant: tenantId };
    if (staffFilter) query.staff = staffFilter;
    if (typeFilter) query.action = ACTION_GROUPS[typeFilter];

    const created = {};
    if (days) created.$gte = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const before = req.query.before ? new Date(req.query.before) : null;
    if (before && !Number.isNaN(before.getTime())) created.$lt = before;
    if (Object.keys(created).length) query.createdAt = created;

    const PAGE = 60;
    const rows = await StaffActivity.find(query).sort({ createdAt: -1 }).limit(PAGE + 1).lean();
    const hasMore = rows.length > PAGE;
    const entries = rows.slice(0, PAGE);

    res.render('staff-activity', {
      title: 'Staff activity',
      members,
      entries,
      filters: { staff: staffFilter, type: typeFilter, days },
      nextBefore: hasMore ? entries[entries.length - 1].createdAt.toISOString() : ''
    });
  })
);

/* ---------- Add ---------- */

router.get('/new', (req, res) => renderForm(res, 200, {}));

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const tenantId = req.user.tenant._id;
    const name = String(req.body.name || '').trim().slice(0, 80);
    const email = String(req.body.email || '').trim().toLowerCase();
    const phoneRaw = String(req.body.phone || '').trim();
    const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
    const permissions = cleanPermissions(req.body.permissions);
    const password = String(req.body.password || '');
    const values = { name, email, phone: phoneRaw, role: detectRole(permissions), permissions, active: true };
    const fail = (error) => renderForm(res, 400, { error, values });

    if (!name) return fail('Enter the staff member’s name.');
    if (!EMAIL_RE.test(email)) return fail('Enter a valid email address. They will use it to log in.');
    if (phoneRaw && !phone) return fail('Enter a valid 10-digit mobile number, or leave it empty.');
    if (!permissions.length) return fail('Choose at least one thing this person can do.');
    if (password.length < 8) return fail('Use at least 8 characters for the password.');
    if (password.length > 72) return fail('The password is too long. Use 72 characters or fewer.');
    if ((await Staff.countDocuments({ tenant: tenantId })) >= MAX_STAFF) return fail(`You can add up to ${MAX_STAFF} staff members.`);
    if ((await Staff.exists({ email })) || (await User.exists({ email }))) return fail('This email already has an account. Use a different email.');

    try {
      await Staff.create({
        tenant: tenantId,
        owner: req.user._id,
        name,
        email,
        phone,
        passwordHash: await bcrypt.hash(password, 12),
        role: values.role,
        permissions
      });
    } catch (error) {
      if (error.code === 11000) return fail('This email already has an account. Use a different email.');
      throw error;
    }

    req.session.staffNotice = `${name} was added. Share the email and password with them. They log in on the normal Log in page.`;
    res.redirect('/dashboard/staff');
  })
);

/* ---------- Edit ---------- */

router.get(
  '/:id/edit',
  asyncHandler(async (req, res) => {
    const member = await findStaff(req);
    if (!member) return res.redirect('/dashboard/staff');
    renderForm(res, 200, {
      member: member.toObject(),
      values: { name: member.name, email: member.email, phone: member.phone, role: member.role, permissions: member.permissions, active: member.active },
      notice: notice(req)
    });
  })
);

router.post(
  '/:id',
  asyncHandler(async (req, res) => {
    const member = await findStaff(req);
    if (!member) return res.redirect('/dashboard/staff');

    const name = String(req.body.name || '').trim().slice(0, 80);
    const phoneRaw = String(req.body.phone || '').trim();
    const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
    const permissions = cleanPermissions(req.body.permissions);
    const active = req.body.active === 'on';
    const values = { name, email: member.email, phone: phoneRaw, role: detectRole(permissions), permissions, active };
    const fail = (error) => renderForm(res, 400, { error, values, member: member.toObject() });

    if (!name) return fail('Enter the staff member’s name.');
    if (phoneRaw && !phone) return fail('Enter a valid 10-digit mobile number, or leave it empty.');
    if (!permissions.length) return fail('Choose at least one thing this person can do.');

    member.name = name;
    member.phone = phone;
    member.permissions = permissions;
    member.role = values.role;
    member.active = active;
    await member.save();

    req.session.staffNotice = `Saved changes for ${name}.${active ? '' : ' This account is disabled and cannot log in.'}`;
    res.redirect('/dashboard/staff');
  })
);

router.post(
  '/:id/password',
  asyncHandler(async (req, res) => {
    const member = await findStaff(req);
    if (!member) return res.redirect('/dashboard/staff');

    const password = String(req.body.password || '');
    if (password.length < 8 || password.length > 72) {
      return renderForm(res, 400, {
        error: 'Use 8 to 72 characters for the new password.',
        member: member.toObject(),
        values: { name: member.name, email: member.email, phone: member.phone, role: member.role, permissions: member.permissions, active: member.active }
      });
    }

    member.passwordHash = await bcrypt.hash(password, 12);
    member.passwordChangedAt = new Date(); // signs them out everywhere
    await member.save();

    req.session.staffNotice = `New password set for ${member.name}. They are signed out until they log in with it.`;
    res.redirect(`/dashboard/staff/${member._id}/edit`);
  })
);

router.post(
  '/:id/delete',
  asyncHandler(async (req, res) => {
    const member = await findStaff(req);
    if (member) {
      await Staff.deleteOne({ _id: member._id });
      req.session.staffNotice = `${member.name} was removed. Their activity history is kept.`;
    }
    res.redirect('/dashboard/staff');
  })
);

module.exports = router;