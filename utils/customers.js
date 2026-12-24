/*
 * Turns a turf's bookings into a customer list.
 *
 * A customer is one phone number. That covers customers who registered on the website, guests who booked
 * without an account and walk-ins the owner added by hand. A booking request for several hours is saved as
 * one booking per hour, so hours that share a booking ID count as ONE booking here.
 */
const FREQUENT_AT = 3;     // this many confirmed or completed bookings makes a customer "frequent"
const NEW_DAYS = 30;       // first booking within this many days = new customer
const INACTIVE_DAYS = 60;  // no booking for this many days = inactive

const COUNTED = new Set(['confirmed', 'completed']);
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const dayNumber = (date) => {
  const [y, m, d] = String(date).split('-').map(Number);
  return Math.floor(Date.UTC(y, (m || 1) - 1, d || 1) / 86400000);
};
const daysBetween = (from, to) => dayNumber(to) - dayNumber(from);
const weekday = (date) => new Date(dayNumber(date) * 86400000).getUTCDay();

const hourLabel = (time) => {
  const hour = Number(String(time).slice(0, 2)) % 24;
  return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
};

/* The value that appears most often (first one wins a tie) */
function mostCommon(values) {
  const counts = new Map();
  values.forEach((value) => counts.set(value, (counts.get(value) || 0) + 1));
  let best = null;
  counts.forEach((count, value) => { if (!best || count > best.count) best = { value, count }; });
  return best ? best.value : null;
}

/* One entry per booking request (hours with the same booking ID are joined) */
function toSessions(bookings, normalizePhone) {
  const sessions = new Map();

  bookings.forEach((b) => {
    const phone = normalizePhone(b.customerPhone);
    if (!phone) return; // erased (deleted customer) or not a usable number

    const id = `${phone}|${b.bookingCode || b._id}`;
    let s = sessions.get(id);
    if (!s) {
      s = {
        phone, name: b.customerName, email: b.customerEmail || '', code: b.bookingCode || '',
        date: b.date, startTime: b.startTime, endTime: b.endTime, hours: 0, amount: 0,
        status: b.status, paymentStatus: b.paymentStatus, createdAt: b.createdAt, hourSlots: []
      };
      sessions.set(id, s);
    }
    s.hours += 1;
    s.amount += Number(b.amount) || 0;
    if (b.startTime < s.startTime) s.startTime = b.startTime;
    if (b.endTime > s.endTime || b.endTime === '00:00') s.endTime = b.endTime;
    if (b.paymentStatus !== 'paid') s.paymentStatus = 'unpaid';
    s.hourSlots.push(b.startTime);
  });

  return [...sessions.values()];
}

function buildCustomers(bookings, registeredCustomers, { today, normalizePhone }) {
  const registered = new Map();
  registeredCustomers.forEach((c) => registered.set(normalizePhone(c.phone), c));

  const byPhone = new Map();
  toSessions(bookings, normalizePhone).forEach((s) => {
    if (!byPhone.has(s.phone)) byPhone.set(s.phone, []);
    byPhone.get(s.phone).push(s);
  });

  /* Registered customers who have not booked yet are on the list too */
  registered.forEach((_, phone) => { if (!byPhone.has(phone)) byPhone.set(phone, []); });

  const customers = [];

  byPhone.forEach((sessions, phone) => {
    sessions.sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`));

    const account = registered.get(phone) || null;
    const counted = sessions.filter((s) => COUNTED.has(s.status));
    const live = sessions.filter((s) => COUNTED.has(s.status) || s.status === 'pending');
    const latest = sessions[0] || null;

    /* "Last" is the latest booking that has happened or is today; "next" is the soonest one still to come */
    const dates = live.map((s) => s.date).sort();
    const pastDates = dates.filter((d) => d <= today);
    const futureDates = dates.filter((d) => d > today);
    const last = pastDates.length ? pastDates[pastDates.length - 1] : null;
    const next = futureDates.length ? futureDates[0] : null;
    const first = dates.length ? dates[0] : null;

    const customer = {
      key: phone,
      phone,
      name: (account && account.name) || (latest && latest.name) || 'Customer',
      email: (account && account.email) || (sessions.find((s) => s.email) || {}).email || '',
      registered: Boolean(account),
      active: account ? account.active !== false : true,
      joinedAt: account ? account.createdAt : null,
      sessions,
      bookings: counted.length,
      hours: counted.reduce((sum, s) => sum + s.hours, 0),
      value: counted.reduce((sum, s) => sum + s.amount, 0),
      unpaid: counted.filter((s) => s.paymentStatus !== 'paid').reduce((sum, s) => sum + s.amount, 0),
      pending: sessions.filter((s) => s.status === 'pending').length,
      cancelled: sessions.filter((s) => s.status === 'cancelled').length,
      first,
      last,
      next,
      favDay: counted.length ? DAY_NAMES[mostCommon(counted.map((s) => weekday(s.date)))] : null,
      favHour: counted.length ? hourLabel(mostCommon(counted.flatMap((s) => s.hourSlots))) : null
    };

    customer.frequent = customer.bookings >= FREQUENT_AT;
    customer.isNew = Boolean(first) && daysBetween(first, today) <= NEW_DAYS && customer.bookings <= 1;
    customer.inactive = Boolean(last) && !next && daysBetween(last, today) > INACTIVE_DAYS;
    customer.daysSince = last ? Math.max(0, daysBetween(last, today)) : null;

    customers.push(customer);
  });

  return customers;
}

/* Bookings per month for the last `count` months, oldest first (the bars on the customer page) */
function monthlyActivity(sessions, today, count = 6) {
  const [year, month] = today.split('-').map(Number);
  const months = [];

  for (let i = count - 1; i >= 0; i -= 1) {
    const index = (month - 1) - i;
    const y = year + Math.floor(index / 12);
    const m = ((index % 12) + 12) % 12;
    months.push({ key: `${y}-${String(m + 1).padStart(2, '0')}`, label: MONTH_NAMES[m], count: 0 });
  }

  sessions.filter((s) => COUNTED.has(s.status)).forEach((s) => {
    const slot = months.find((x) => x.key === s.date.slice(0, 7));
    if (slot) slot.count += 1;
  });

  return months;
}

module.exports = { FREQUENT_AT, NEW_DAYS, INACTIVE_DAYS, buildCustomers, monthlyActivity };