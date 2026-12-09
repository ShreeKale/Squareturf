/* Helpers for blocked periods (models/SlotBlock.js) */
const { toMinutes } = require('./helpers');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isAllDay = (block) => !block.startTime || !block.endTime;

const coversDate = (block, date) => block.startDate <= date && date <= block.endDate;

/* Does this block take the given hourly slot on the given date? */
function blocksSlot(block, date, slot) {
  if (!coversDate(block, date)) return false;
  if (isAllDay(block)) return true;
  return toMinutes(slot.startTime) < toMinutes(block.endTime) && toMinutes(slot.endTime) > toMinutes(block.startTime);
}

/* "12 Dec 2026" */
function prettyDate(date) {
  const [y, m, d] = String(date).split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/* "9 AM" or "9:30 AM"; 24:00 shows as midnight */
function prettyTime(time) {
  const total = toMinutes(time);
  if (total === null) return '';
  const hours = Math.floor(total / 60) % 24;
  const minutes = total % 60;
  const suffix = hours < 12 ? 'AM' : 'PM';
  return `${hours % 12 || 12}${minutes ? ':' + String(minutes).padStart(2, '0') : ''} ${suffix}`;
}

/* "12 Dec 2026", "12 Dec 2026 to 15 Dec 2026", plus the hours when only part of each day is blocked */
function describeBlock(block) {
  const days = block.startDate === block.endDate
    ? prettyDate(block.startDate)
    : `${prettyDate(block.startDate)} to ${prettyDate(block.endDate)}`;
  return isAllDay(block) ? days : `${days}, ${prettyTime(block.startTime)} to ${prettyTime(block.endTime)}`;
}

/* What the public page and the availability API send to the browser */
const publicView = (block) => ({
  reason: block.reason,
  allDay: isAllDay(block),
  startDate: block.startDate,
  endDate: block.endDate,
  startTime: block.startTime || '',
  endTime: block.endTime || '',
  text: describeBlock(block)
});

module.exports = { isAllDay, coversDate, blocksSlot, prettyDate, prettyTime, describeBlock, publicView };