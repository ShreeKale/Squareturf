/*
 * Booking statuses that follow the clock.
 *
 *   pending   and the slot has ended  ->  expired    (the turf never answered the request)
 *   confirmed and the slot has ended  ->  completed  (the owner had approved it and the slot has been played)
 *
 * Nothing runs on a timer (Vercel has none). Instead the pages that show bookings call
 * settleBookingStatuses() first, so what people see is always up to date.
 * Times are India time, the same clock the booking IDs use.
 */
const Booking = require('../models/Booking');

/* "Now" in India time: { date: 'YYYY-MM-DD', time: 'HH:mm' } */
function istNow(at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(at).map((part) => [part.type, part.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/* Has this booking's slot finished? */
function slotEnded(booking, now = istNow()) {
  return booking.date < now.date || (booking.date === now.date && booking.endTime <= now.time);
}

/* Moves finished slots to their final status. `filter` narrows it (one turf, one customer, one request). */
async function settleBookingStatuses(filter = {}) {
  try {
    const now = istNow();
    const ended = { $or: [{ date: { $lt: now.date } }, { date: now.date, endTime: { $lte: now.time } }] };

    await Booking.updateMany({ ...filter, status: 'pending', ...ended }, { status: 'expired' });
    await Booking.updateMany({ ...filter, status: 'confirmed', ...ended }, { status: 'completed' });
  } catch (error) {
    console.error('[bookings] could not update statuses:', error.message);
  }
}

module.exports = { istNow, slotEnded, settleBookingStatuses };