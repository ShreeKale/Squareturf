/*
 * Customer management for the owner dashboard.
 *   /dashboard/customers        list, search, filters, top customers
 *   /dashboard/customers/:key   one customer: contact details, booking history, activity (key = 10-digit phone)
 */
const express = require('express');

const Booking = require('../models/Booking');
const Customer = require('../models/Customer');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler, normalizePhone } = require('../utils/helpers');
const { istNow, settleBookingStatuses } = require('../utils/bookingStatus');
const { FREQUENT_AT, NEW_DAYS, INACTIVE_DAYS, buildCustomers, monthlyActivity } = require('../utils/customers');

const router = express.Router();
router.use(requireAuth, requireOwner);

async function loadCustomers(tenant) {
  await settleBookingStatuses({ tenant: tenant._id });

  const [bookings, accounts] = await Promise.all([
    Booking.find({ tenant: tenant._id }).sort({ date: -1, startTime: -1 }).lean(),
    Customer.find({ tenant: tenant._id }).lean()
  ]);

  return buildCustomers(bookings, accounts, { today: istNow().date, normalizePhone });
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const tenant = req.user.tenant;
    const today = istNow().date;
    const all = await loadCustomers(tenant);

    /* The list page only needs a summary per customer, not every booking */
    const customers = all
      .map(({ sessions, ...rest }) => rest)
      .sort((a, b) => (b.last || '').localeCompare(a.last || '') || a.name.localeCompare(b.name))
      .slice(0, 1000);

    const stats = {
      total: all.length,
      frequent: all.filter((c) => c.frequent).length,
      isNew: all.filter((c) => c.isNew).length,
      activeRecent: all.filter((c) => c.last && c.daysSince <= NEW_DAYS).length
    };

    const top = customers
      .filter((c) => c.frequent)
      .sort((a, b) => b.bookings - a.bookings || b.value - a.value)
      .slice(0, 5);

    res.render('customers', {
      title: 'Customers',
      tenant,
      customers,
      stats,
      top,
      limits: { FREQUENT_AT, NEW_DAYS, INACTIVE_DAYS },
      today
    });
  })
);

router.get(
  '/:key',
  asyncHandler(async (req, res) => {
    const tenant = req.user.tenant;
    const key = normalizePhone(req.params.key);
    if (!key) return res.redirect('/dashboard/customers');

    const customer = (await loadCustomers(tenant)).find((c) => c.key === key);
    if (!customer) return res.redirect('/dashboard/customers');

    res.render('customer-detail', {
      title: customer.name,
      tenant,
      customer,
      history: customer.sessions.slice(0, 100),
      activity: monthlyActivity(customer.sessions, istNow().date),
      limits: { FREQUENT_AT, NEW_DAYS, INACTIVE_DAYS }
    });
  })
);

module.exports = router;