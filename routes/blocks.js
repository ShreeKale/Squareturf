/*
 * Blocked slots: the owner blocks any date range (maintenance, an event, a holiday ...) and gives a reason.
 * Customers cannot book blocked times, and the reason is shown on the turf page.
 * Lives at /dashboard/blocks.
 */
const express = require('express');

const Booking = require('../models/Booking');
const SlotBlock = require('../models/SlotBlock');

const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler, getLocalDateString, isValidDateString, isValidTime, toMinutes } = require('../utils/helpers');
const { blocksSlot, describeBlock, isAllDay } = require('../utils/blocks');

const router = express.Router();

const MAX_RANGE_DAYS = 366;
const MAX_ACTIVE_BLOCKS = 100;
const MAX_REASON = 120;
const ACTIVE_BOOKING_STATUSES = ['pending', 'confirmed'];
const DAY_MS = 24 * 60 * 60 * 1000;

router.use(requireAuth, requireOwner);

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

const render = async (res, tenant, extra = {}) => {
  const today = getLocalDateString();
  const [upcoming, past] = await Promise.all([
    SlotBlock.find({ tenant: tenant._id, endDate: { $gte: today } }).sort({ startDate: 1, startTime: 1 }).lean(),
    SlotBlock.find({ tenant: tenant._id, endDate: { $lt: today } }).sort({ endDate: -1 }).limit(10).lean()
  ]);
  const withText = (block) => ({ ...block, text: describeBlock(block), allDay: isAllDay(block) });

  res.status(extra.status || 200).render('blocks', {
    title: 'Blocked slots',
    tenant,
    today,
    upcoming: upcoming.map(withText),
    past: past.map(withText),
    values: extra.values || {},
    error: extra.error || null,
    open24: !!tenant.open24Hours,
    openingTime: tenant.openingTime,
    closingTime: tenant.closingTime
  });
};

router.get(
  '/',
  asyncHandler(async (req, res) => {
    await render(res, req.user.tenant);
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const tenant = req.user.tenant;
    const body = req.body || {};
    const values = {
      startDate: String(body.startDate || '').trim(),
      endDate: String(body.endDate || '').trim(),
      wholeDay: body.wholeDay === '1',
      startTime: String(body.startTime || '').trim(),
      endTime: String(body.endTime || '').trim(),
      reason: String(body.reason || '').trim().replace(/\s+/g, ' ')
    };
    const fail = (error) => render(res, tenant, { status: 400, values, error });
    const today = getLocalDateString();

    if (!values.endDate) values.endDate = values.startDate;

    if (!isValidDateString(values.startDate) || !isValidDateString(values.endDate)) return fail('Please choose the dates to block.');
    if (values.endDate < values.startDate) return fail('The last date cannot be before the first date.');
    if (values.endDate < today) return fail('That period has already passed. Choose today or a later date.');
    if (daysBetween(values.startDate, values.endDate) > MAX_RANGE_DAYS) return fail('You can block up to one year at a time.');

    if (!values.reason) return fail('Please give a reason. Customers see it on your website.');
    if (values.reason.length > MAX_REASON) return fail(`Please keep the reason within ${MAX_REASON} characters.`);

    let startTime = '';
    let endTime = '';
    if (!values.wholeDay) {
      const endOk = isValidTime(values.endTime) || values.endTime === '24:00';
      if (!isValidTime(values.startTime) || !endOk) return fail('Please choose the start and end time, or tick "Whole day".');
      if (toMinutes(values.endTime) <= toMinutes(values.startTime)) return fail('The end time must be after the start time.');
      startTime = values.startTime;
      endTime = values.endTime;
    }

    if ((await SlotBlock.countDocuments({ tenant: tenant._id, endDate: { $gte: today } })) >= MAX_ACTIVE_BLOCKS) {
      return fail('You have too many upcoming blocks. Remove some you no longer need.');
    }

    const block = await SlotBlock.create({
      tenant: tenant._id,
      startDate: values.startDate,
      endDate: values.endDate,
      startTime,
      endTime,
      reason: values.reason
    });

    /* Bookings that already exist in the blocked period are not touched, but the owner is told about them */
    const existing = await Booking.find({
      tenant: tenant._id,
      date: { $gte: block.startDate, $lte: block.endDate },
      status: { $in: ACTIVE_BOOKING_STATUSES }
    })
      .select('date startTime endTime')
      .lean();
    const clashing = existing.filter((booking) => blocksSlot(block, booking.date, booking)).length;

    req.session.flash =
      `Blocked ${describeBlock(block)}.` +
      (clashing
        ? ` ${clashing} existing ${clashing === 1 ? 'booking falls' : 'bookings fall'} in this period and ${clashing === 1 ? 'was' : 'were'} not cancelled. Check them in Bookings.`
        : '');
    res.redirect('/dashboard/blocks');
  })
);

router.post(
  '/:id/delete',
  asyncHandler(async (req, res) => {
    if (/^[a-f0-9]{24}$/.test(req.params.id)) {
      await SlotBlock.deleteOne({ _id: req.params.id, tenant: req.user.tenant._id });
    }
    req.session.flash = 'Block removed. Those times can be booked again.';
    res.redirect('/dashboard/blocks');
  })
);

module.exports = router;