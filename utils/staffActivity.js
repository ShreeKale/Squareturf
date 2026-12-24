/*
 * Writes the staff activity history. Logging never blocks or breaks a request: a failed write is only printed.
 */
const StaffActivity = require('../models/StaffActivity');
const Booking = require('../models/Booking');

const clip = (v, n = 200) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

async function logActivity(staff, { action, label, detail = '', ip = '' }) {
  try {
    await StaffActivity.create({
      tenant: staff.tenant,
      staff: staff._id,
      staffName: staff.name,
      action,
      label,
      detail: clip(detail),
      ip: clip(ip, 60)
    });
  } catch (error) {
    console.error('[staff] could not write activity:', error.message);
  }
}

const bookingText = (b) => {
  if (!b) return 'a booking';
  const who = b.customerName ? ` for ${b.customerName}` : '';
  const when = b.date ? `, ${b.date} ${b.startTime || ''}`.trimEnd() : '';
  return `${b.bookingCode || 'booking'}${who}${when}`;
};

/*
 * Works out what a finished staff request did and records it. Only changes that really happened are recorded:
 * for a status or payment change the booking is read again, so a request the server refused leaves no entry.
 */
async function describeAndLog(staff, req, statusCode) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return;
  const path = req.originalUrl.split('?')[0].replace(/\/+$/, '');
  const ip = req.ip;

  if (statusCode === 403) {
    return logActivity(staff, { action: 'denied', label: 'Tried something without permission', detail: `${method} ${path}`, ip });
  }
  if (statusCode >= 400) return;

  let hit = path.match(/^\/dashboard\/bookings\/([^/]+)\/status$/);
  if (hit) {
    const want = String((req.body && req.body.status) || '');
    const b = await Booking.findOne({ _id: hit[1], tenant: staff.tenant }).lean().catch(() => null);
    if (!b || b.status !== want) return;
    const verb = { confirmed: 'Confirmed', cancelled: 'Cancelled', completed: 'Marked completed', pending: 'Reopened' }[want] || `Set ${want}`;
    return logActivity(staff, { action: `booking.${want}`, label: `${verb} a booking`, detail: bookingText(b), ip });
  }

  hit = path.match(/^\/dashboard\/bookings\/([^/]+)\/payment$/);
  if (hit) {
    const paid = (req.body && req.body.paymentStatus) === 'paid';
    const b = await Booking.findOne({ _id: hit[1], tenant: staff.tenant }).lean().catch(() => null);
    if (!b || (b.paymentStatus === 'paid') !== paid) return;
    return logActivity(staff, { action: paid ? 'payment.paid' : 'payment.unpaid', label: paid ? 'Marked a booking paid' : 'Marked a booking unpaid', detail: bookingText(b), ip });
  }

  if (path === '/dashboard/bookings') {
    const b = req.body || {};
    return logActivity(staff, {
      action: 'booking.create',
      label: 'Added a booking',
      detail: `${b.customerName || 'Customer'} (${b.customerPhone || 'no phone'}), ${b.date || ''} ${b.startTime || ''}–${b.endTime || ''}`,
      ip
    });
  }

  if (path.indexOf('/dashboard/blocks') === 0) {
    const b = req.body || {};
    const removing = /\/(delete|remove)$/.test(path) || method === 'DELETE';
    return logActivity(staff, {
      action: removing ? 'block.remove' : 'block.add',
      label: removing ? 'Removed a blocked slot' : 'Blocked slots',
      detail: [b.reason, b.fromDate && `${b.fromDate}${b.toDate ? ' to ' + b.toDate : ''}`].filter(Boolean).join(' · '),
      ip
    });
  }

  if (path === '/dashboard/staff/me') {
    return logActivity(staff, { action: 'account.password', label: 'Changed their password', ip });
  }
}

module.exports = { logActivity, describeAndLog };