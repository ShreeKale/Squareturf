/*
 * What staff may do. One list of permissions, a few ready-made roles, and the rule that maps
 * a request (method + address + form values) to the permission it needs.
 * Anything not listed here is for the owner only (website settings, hero images, reviews, staff ...).
 */

const PERMISSIONS = [
  { key: 'view_bookings', label: 'View bookings', hint: 'See the Overview and the Bookings list.' },
  { key: 'create_bookings', label: 'Add bookings', hint: 'Create walk-in and phone bookings.' },
  { key: 'confirm_bookings', label: 'Confirm requests', hint: 'Confirm pending requests and reopen them.' },
  { key: 'cancel_bookings', label: 'Cancel bookings', hint: 'Cancel a request or booking. This frees the slot.' },
  { key: 'update_payments', label: 'Update payments', hint: 'Mark bookings paid or unpaid.' },
  { key: 'view_customers', label: 'View customers', hint: 'See customer contact details and history.' },
  { key: 'manage_blocks', label: 'Manage blocked slots', hint: 'Block and unblock dates and hours.' }
];

const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

const ROLES = {
  manager: { label: 'Manager', hint: 'Everything staff can do.', permissions: PERMISSION_KEYS },
  frontdesk: {
    label: 'Front desk',
    hint: 'Takes bookings and payments at the counter.',
    permissions: ['view_bookings', 'create_bookings', 'confirm_bookings', 'update_payments', 'view_customers']
  },
  viewer: { label: 'View only', hint: 'Can look at bookings but change nothing.', permissions: ['view_bookings'] },
  custom: { label: 'Custom', hint: 'Pick exactly what this person can do.', permissions: [] }
};

const roleLabel = (role) => (ROLES[role] ? ROLES[role].label : 'Custom');

/* Keeps only known permissions. Any booking permission also needs "View bookings", because every action returns to that list. */
function cleanPermissions(input) {
  const list = (Array.isArray(input) ? input : input ? [input] : []).map(String);
  const picked = PERMISSION_KEYS.filter((k) => list.includes(k));
  const needsView = ['create_bookings', 'confirm_bookings', 'cancel_bookings', 'update_payments'];
  if (picked.some((k) => needsView.includes(k)) && !picked.includes('view_bookings')) picked.unshift('view_bookings');
  return PERMISSION_KEYS.filter((k) => picked.includes(k));
}

/* Which ready-made role matches this set of permissions exactly (otherwise "custom") */
function detectRole(permissions) {
  const mine = [...permissions].sort().join(',');
  const hit = ['manager', 'frontdesk', 'viewer'].find((r) => [...ROLES[r].permissions].sort().join(',') === mine);
  return hit || 'custom';
}

/* First page a staff member can open after logging in */
function landingFor(permissions) {
  if (permissions.includes('view_bookings')) return '/dashboard';
  if (permissions.includes('view_customers')) return '/dashboard/customers';
  if (permissions.includes('manage_blocks')) return '/dashboard/blocks';
  return '/dashboard/staff/me';
}

/*
 * Permission needed for a request:
 *   a key from PERMISSION_KEYS -> staff need that permission
 *   'any'                      -> every staff member (their own password page)
 *   null                       -> owner only
 */
function requiredPermission(method, path, body) {
  const m = String(method || 'GET').toUpperCase();
  const p = String(path || '').replace(/\/+$/, '') || '/';
  const read = m === 'GET' || m === 'HEAD';

  if (p === '/dashboard' && read) return 'view_bookings';
  if (p === '/dashboard/bookings') return read ? 'view_bookings' : m === 'POST' ? 'create_bookings' : null;

  let hit = p.match(/^\/dashboard\/bookings\/[^/]+\/(status|payment)$/);
  if (hit && m === 'POST') {
    if (hit[1] === 'payment') return 'update_payments';
    return String((body && body.status) || '') === 'cancelled' ? 'cancel_bookings' : 'confirm_bookings';
  }

  if (p === '/dashboard/customers' || p.indexOf('/dashboard/customers/') === 0) return read ? 'view_customers' : null;
  if (p === '/dashboard/blocks' || p.indexOf('/dashboard/blocks/') === 0) return 'manage_blocks';
  if (p === '/dashboard/staff/me') return 'any';
  return null;
}

module.exports = { PERMISSIONS, PERMISSION_KEYS, ROLES, roleLabel, cleanPermissions, detectRole, landingFor, requiredPermission };