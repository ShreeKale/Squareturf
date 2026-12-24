/*
 * Staff sessions.
 *
 * A staff member logs in on the normal Log in page. The session then holds the owner's account id (so every
 * owner page keeps working as it is) AND the staff id. This gate runs before any owner page and decides
 * whether that staff member may open it:
 *   - the staff account must still exist and be active (removing or disabling someone logs them out at once)
 *   - the page must be on the list in utils/staffAccess.js and the staff member must hold that permission
 *   - anything else under /dashboard, /admin or /onboarding is refused
 * Owners (no staffId in the session) pass straight through, so nothing changes for them.
 */
const Staff = require('../models/Staff');
const { requiredPermission } = require('../utils/staffAccess');
const { describeAndLog } = require('../utils/staffActivity');

const GUARDED = /^\/(dashboard|admin|onboarding)(\/|$)/;

module.exports = async function staffGate(req, res, next) {
  try {
    const staffId = req.session && req.session.staffId;
    if (!staffId) return next();

    const staff = await Staff.findById(staffId).lean();
    const passwordChanged = staff && staff.passwordChangedAt && new Date(staff.passwordChangedAt).getTime() > (req.session.staffAt || 0);
    if (!staff || !staff.active || passwordChanged) {
      return req.session.destroy(() => res.redirect('/login'));
    }

    /* Someone else logged in over this session (an owner on a shared browser): it is no longer a staff session */
    if (String(staff.owner) !== String(req.session.userId)) {
      delete req.session.staffId;
      delete req.session.staffAt;
      return next();
    }

    /* For menus and buttons in the views */
    res.locals.staffSession = { id: String(staff._id), name: staff.name, role: staff.role, permissions: staff.permissions };

    if (!GUARDED.test(req.path)) return next();

    const need = requiredPermission(req.method, req.originalUrl.split('?')[0], req.body);
    const allowed = need === 'any' || (need && staff.permissions.includes(need));

    /* Record what happened once the response is out */
    res.on('finish', () => {
      describeAndLog(staff, req, res.statusCode).catch(() => {});
    });

    if (allowed) return next();

    const message = 'Your staff account does not have permission to do this. Ask the owner to change your access.';
    const wantsJson = req.xhr || /json/i.test(req.get('accept') || '') || /json/i.test(req.get('content-type') || '');
    if (wantsJson) return res.status(403).json({ ok: false, error: message });
    return res.status(403).render('error', { title: 'No access', message });
  } catch (error) {
    next(error);
  }
};