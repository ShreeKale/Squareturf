/*
 * Booking IDs, for example  ST110-141226-01
 *   ST      SquareTurf
 *   110     the turf's own number (every turf gets one, so an ID shows which turf it belongs to)
 *   141226  the day the booking was made, DDMMYY (India time)
 *   01      that turf's booking number for the day (01, 02, 03 ...)
 * Slots booked together in one request share one booking ID.
 */
const Counter = require('../models/Counter');
const Tenant = require('../models/Tenant');

const TURF_NUMBER_START = 101; // the first turf is ST101

/* DDMMYY of a moment, in India time whatever the server's clock zone is */
function ddmmyy(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: '2-digit'
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('day')}${get('month')}${get('year')}`;
}

/* The turf's number. Given out once, the first time it is needed, and never changes. */
const numbering = new Map(); // turfs being numbered right now, so two quick requests do not use up two numbers

async function ensureTurfNumber(tenant) {
  if (tenant.turfNo) return tenant.turfNo;

  const key = String(tenant._id);
  if (!numbering.has(key)) {
    numbering.set(key, giveTurfNumber(tenant).finally(() => numbering.delete(key)));
  }
  const turfNo = await numbering.get(key);
  tenant.turfNo = turfNo;
  return turfNo;
}

async function giveTurfNumber(tenant) {
  const counter = await Counter.findOneAndUpdate({ _id: 'turf' }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  const wanted = TURF_NUMBER_START - 1 + counter.seq;

  const updated = await Tenant.findOneAndUpdate(
    { _id: tenant._id, $or: [{ turfNo: { $exists: false } }, { turfNo: null }] },
    { $set: { turfNo: wanted } },
    { new: true }
  ).select('turfNo').lean();

  // someone else gave this turf its number a moment ago: use that one
  return updated ? updated.turfNo : (await Tenant.findById(tenant._id).select('turfNo').lean()).turfNo;
}

/* The next booking ID for this turf, for example ST110-141226-01 */
async function nextBookingCode(tenant, when = new Date()) {
  const turfNo = await ensureTurfNumber(tenant);
  const day = ddmmyy(when);
  const counter = await Counter.findOneAndUpdate(
    { _id: `b:${tenant._id}:${day}` },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );
  return `ST${turfNo}-${day}-${String(counter.seq).padStart(2, '0')}`;
}

module.exports = { nextBookingCode, ensureTurfNumber, ddmmyy, TURF_NUMBER_START };