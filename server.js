require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const morgan = require('morgan');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const User = require('./models/User');
const Tenant = require('./models/Tenant');
const Booking = require('./models/Booking');
const Plan = require('./models/Plan');
const Customer = require('./models/Customer');
const Review = require('./models/Review');
const SlotBlock = require('./models/SlotBlock');

const { requireAuth, requireOwner, requireAdmin } = require('./middleware/auth');
const tenantResolver = require('./middleware/tenant');

const {
  MAX_SLOTS_PER_REQUEST,
  asyncHandler,
  getLocalDateString,
  getLocalTimeString,
  isValidDateString,
  isValidTime,
  makeHourlySlots,
  overlaps,
  slotKey,
  normalizeSlots,
  normalizePhone,
  isValidEmail,
  groupConsecutive
} = require('./utils/helpers');

const { buildAnalytics } = require('./utils/analytics');
const { createRateLimiter } = require('./utils/rateLimit');
const { isOperatingDay, nextStepPath } = require('./utils/onboarding');
const { themeFor } = require('./utils/themes');
const { priceForSlot, priceSummary } = require('./utils/pricing');
const { ALLOWED_ICON_SIZES, SERVICE_WORKER, buildIcon, buildManifest } = require('./utils/pwa');
const { buildLogoIcon } = require('./utils/pwaLogo');
const { startEmailVerification, initMail } = require('./utils/mailer');
const bookingMail = require('./utils/bookingEmails');
const { nextBookingCode, ensureTurfNumber } = require('./utils/bookingCode');
const { blocksSlot, publicView: blockView, describeBlock } = require('./utils/blocks');

const { connectDb } = require('./utils/db');
const onboardingRouter = require('./routes/onboarding');
const settingsRouter = require('./routes/settings');
const blocksRouter = require('./routes/blocks');
const heroRouter = require('./routes/hero');
const reviewsRouter = require('./routes/reviews');
const { istNow, slotEnded, settleBookingStatuses } = require('./utils/bookingStatus');
const chatButtonRouter = require('./routes/chatButton');
const templateRouter = require('./routes/template');
const passwordResetRouter = require('./routes/passwordReset');
const customersRouter = require('./routes/customers');
const staffRouter = require('./routes/staff');
const profileRouter = require('./routes/profile');
const offersRouter = require('./routes/offers');
const coupons = require('./utils/coupons');
const Staff = require('./models/Staff');
const staffGate = require('./middleware/staffGate');
const { landingFor } = require('./utils/staffAccess');
const { logActivity } = require('./utils/staffActivity');

const app = express();

const PORT = process.env.PORT || 5000;
const BASE_DOMAIN = String(process.env.BASE_DOMAIN || 'localhost').toLowerCase();
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
/* On Vercel the app is never "local", even if BASE_DOMAIN was not set */
const IS_LOCAL = BASE_DOMAIN === 'localhost' && !process.env.VERCEL;

/* Turf websites on their own subdomain (royalturf.yourdomain.com) need your own domain with a wildcard DNS record.
   On a plain *.vercel.app address they cannot work, so turf pages are linked as /turf/royalturf instead. */
const USE_SUBDOMAINS = !IS_LOCAL && BASE_DOMAIN.includes('.') && !BASE_DOMAIN.endsWith('.vercel.app');

const ACTIVE_BOOKING_STATUSES = ['pending', 'confirmed'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'cancelled', 'completed'];
const SUBSCRIPTION_STATUSES = ['trial', 'active', 'past_due', 'cancelled', 'suspended'];

/* Pages an action button may send the owner back to */
const RETURN_PATHS = new Set(['/dashboard', '/dashboard/bookings']);
const getReturnPath = (value) => (RETURN_PATHS.has(value) ? value : '/dashboard/bookings');

/* =========================================================
   APP CONFIG
========================================================= */

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

/* Vercel sits in front of the app: trust it for the real IP, host name and https */
app.set('trust proxy', 1);

if (IS_PRODUCTION && !process.env.SESSION_SECRET) {
  console.warn('SESSION_SECRET is not set. Add a long random value in your environment variables.');
}

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(morgan(IS_PRODUCTION ? 'combined' : 'dev'));

/* Connects to MongoDB once, and adds the plans and the admin account once, for each server instance */
let ready = null;
function ensureReady() {
  if (!ready) {
    ready = connectDb()
      .then(async () => {
        await seedPlans();
        await createAdmin();
        initMail();
      })
      .catch((error) => {
        ready = null; // try again on the next request
        throw error;
      });
  }
  return ready;
}

/* Open this address to check the database: /healthz */
app.get('/healthz', async (req, res) => {
  try {
    await ensureReady();
    res.json({ ok: true, database: 'connected' });
  } catch (error) {
    res.status(503).json({ ok: false, database: 'not connected', fix: error.hint || 'See the server log.' });
  }
});

/* Everything below needs the database. If it is down, show a clear page instead of hanging. */
app.use((req, res, next) => {
  ensureReady().then(
    () => next(),
    (error) => {
      console.error('Database not available:', error.message);
      res.status(503).render('error', {
        title: 'Service unavailable',
        message: 'We cannot reach the database right now. Please try again in a moment.'
      });
    }
  );
});

/* The session store is created after the database is connected, and shares its connection */
let sessionMiddleware = null;
app.use((req, res, next) => {
  if (!sessionMiddleware) {
    sessionMiddleware = session({
      secret: process.env.SESSION_SECRET || 'squareturf-development-secret',
      resave: false,
      saveUninitialized: false,
      store: MongoStore.create({ client: mongoose.connection.getClient() }),
      cookie: {
        maxAge: 1000 * 60 * 60 * 24 * 7,
        httpOnly: true,
        sameSite: 'lax',
        secure: IS_PRODUCTION
      }
    });
  }
  sessionMiddleware(req, res, next);
});

/* Values every view can use */
app.use((req, res, next) => {
  res.locals.currentUser = null; // replaced by requireAuth on logged-in pages
  res.locals.isLoggedIn = Boolean(req.session.userId);
  res.locals.ownerNav = /^\/dashboard(\/|$)/.test(req.path); // shows the owner menu under the header
  res.locals.navPath = req.path;
  res.locals.baseDomain = BASE_DOMAIN;
  res.locals.port = PORT;

  /* Public address of a turf website, for links and for showing to the owner */
  const origin = `${req.protocol}://${req.get('host')}`;
  res.locals.siteUrlFor = (slug) =>
    USE_SUBDOMAINS ? `https://${slug}.${BASE_DOMAIN}`
    : IS_LOCAL ? `http://${slug}.localhost:${PORT}`
    : `${origin}/turf/${slug}`;
  res.locals.siteLabelFor = (slug) =>
    USE_SUBDOMAINS ? `${slug}.${BASE_DOMAIN}`
    : IS_LOCAL ? `${slug}.localhost`
    : `${req.get('host')}/turf/${slug}`;
  res.locals.useSubdomains = USE_SUBDOMAINS || IS_LOCAL;

  /* One-time message set with req.session.flash */
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;

  next();
});

app.use(tenantResolver);

/* Sign-up steps 2 to 6 (step 1 is /register) */
/* Staff sessions: checks what a staff member may open before any owner page runs */
app.use(staffGate);

app.use('/onboarding', onboardingRouter);

/* =========================================================
   HELPERS
========================================================= */

/* Buttons that update the page in place (head.ejs) send X-Requested-With: fetch and get a short JSON answer */
const wantsJson = (res) => res.req.get('X-Requested-With') === 'fetch';

const renderError = (res, status, title, message) =>
  wantsJson(res) ? res.status(status).json({ ok: false, message }) : res.status(status).render('error', { title, message });

const getPublicTenant = (slug) =>
  slug
    ? Tenant.findOne({ slug: String(slug).toLowerCase(), isPublished: true }).lean()
    : null;

/* ---------- Customer session (one logged-in customer per turf website) ---------- */

const customerLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30 });

const toCustomerView = ({ name, phone, email }) => ({ name, phone, email });

async function getSessionCustomer(req, tenant) {
  const id = (req.session.customers || {})[String(tenant._id)];

  if (!id || !mongoose.isValidObjectId(id)) return null;
  const customer = await Customer.findOne({ _id: id, tenant: tenant._id }).lean();

  /* A deactivated account is not logged in, even from an older session */
  return customer && customer.active !== false ? customer : null;
}

function setSessionCustomer(req, tenant, customer) {
  req.session.customers = { ...req.session.customers, [String(tenant._id)]: String(customer._id) };
}

function clearSessionCustomer(req, tenant) {
  const customers = { ...req.session.customers };
  delete customers[String(tenant._id)];
  req.session.customers = customers;
}

async function renderTurfPage(req, res, tenant) {
  const customer = await getSessionCustomer(req, tenant);

  /* Closures coming up (maintenance, events ...) are shown to customers with their reason */
  const upcomingBlocks = await SlotBlock.find({ tenant: tenant._id, endDate: { $gte: getLocalDateString() } })
    .sort({ startDate: 1, startTime: 1 })
    .limit(20)
    .lean();

  /* Offers the owner switched on for the website. A failure here must never stop the page loading. */
  const offers = await coupons.publicOffers(tenant).catch((error) => {
    console.error('[offers] could not load offers:', error.message);
    return [];
  });

  res.render('public-turf', {
    title: tenant.name,
    tenant,
    offers,
    blocks: upcomingBlocks.map(blockView),
    customer: customer ? toCustomerView(customer) : null,
    theme: themeFor(tenant.theme),
    pricing: priceSummary(tenant),
    pwaBase: pwaBaseFor(req, tenant)
  });
}

/* Where the install files of a turf live: the site root on its own subdomain, otherwise under /turf/<slug> */
const pwaBaseFor = (req, tenant) => (req.publicTenant ? '' : `/turf/${tenant.slug}`);

/* Finds the published turf for /api/public/:slug/... routes and puts it on req.turf */
const loadPublicTurf = asyncHandler(async (req, res, next) => {
  const tenant = await getPublicTenant(req.params.slug);

  if (!tenant) return res.status(404).json({ message: 'Turf not found.' });

  req.turf = tenant;
  next();
});

/* Hourly slots for a date, each marked available or booked */
async function getAvailability(tenant, date, blocks = []) {
  if (!isOperatingDay(tenant, date)) return []; // closed that day

  const bookings = await Booking.find({
    tenant: tenant._id,
    date,
    status: { $in: ACTIVE_BOOKING_STATUSES }
  })
    .select('startTime endTime')
    .lean();

  return makeHourlySlots(tenant.openingTime, tenant.closingTime).map((slot) => {
    const block = blocks.find((item) => blocksSlot(item, date, slot)); // blocked by the owner (maintenance ...)

    return {
      ...slot,
      available: !block && !bookings.some((booking) => overlaps(booking, slot)),
      blocked: Boolean(block),
      blockReason: block ? block.reason : '',
      price: priceForSlot(tenant, date, slot.startTime)
    };
  });
}

/* Blocked periods that touch one date */
const getBlocksOn = (tenant, date) =>
  SlotBlock.find({ tenant: tenant._id, startDate: { $lte: date }, endDate: { $gte: date } }).lean();

/* =========================================================
   PUBLIC PAGES
========================================================= */

app.get(
  '/',
  asyncHandler(async (req, res) => {
    if (req.publicTenant) return renderTurfPage(req, res, req.publicTenant);

    res.render('home', { title: 'SquareTurf' });
  })
);

app.get(
  '/turf/:slug',
  asyncHandler(async (req, res) => {
    const tenant = await getPublicTenant(req.params.slug);

    if (!tenant) {
      return renderError(res, 404, 'Turf not found', 'This turf website is unavailable.');
    }

    await renderTurfPage(req, res, tenant);
  })
);

/* ---------- Install as an app (manifest, service worker, icon) ----------
   Served both on a turf's own subdomain (/manifest.webmanifest) and under /turf/<slug>/ */

const pwaTurf = async (req) => req.publicTenant || getPublicTenant(req.params.slug);

const pwaRoute = (file, handler) =>
  app.get(
    [`/${file}`, `/turf/:slug/${file}`],
    asyncHandler(async (req, res) => {
      const tenant = await pwaTurf(req);
      if (!tenant) return res.status(404).end();

      res.set('Cache-Control', 'public, max-age=0, must-revalidate');
      await handler(req, res, tenant, pwaBaseFor(req, tenant), themeFor(tenant.theme).colors[600]);
    })
  );

pwaRoute('manifest.webmanifest', (req, res, tenant, base, color) => {
  const manifest = buildManifest(tenant, color, base);

  /* Android draws the first splash from the icon and this colour: make it the same plain background as the
     turf's own launch screen (white, or near black for a dark theme) so the two look like one screen */
  manifest.background_color = themeFor(tenant.theme).mode === 'dark' ? '#0a0a0a' : '#ffffff';

  /* The icons come from the owner's logo, so a new logo needs a new address or phones keep the old picture */
  if (tenant.logoUrl && Array.isArray(manifest.icons)) {
    const version = crypto.createHash('md5').update(tenant.logoUrl).digest('hex').slice(0, 8);

    /* Every icon, whatever its original address, is served from the logo route (see icon-:size.png below) */
    manifest.icons = manifest.icons.map((icon) => {
      const size = parseInt(icon.sizes, 10);
      return { ...icon, type: 'image/png', src: `${base}/icon-${ALLOWED_ICON_SIZES.has(size) ? size : 512}.png?v=${version}` };
    });
  }

  res.type('application/manifest+json').send(JSON.stringify(manifest));
});

pwaRoute('sw.js', (req, res) => {
  res.type('application/javascript').send(SERVICE_WORKER);
});

pwaRoute('icon-:size.png', async (req, res, tenant, base, color) => {
  const size = Number(req.params.size);
  if (!ALLOWED_ICON_SIZES.has(size)) return res.status(404).end();

  /* The turf's own logo if it has one, otherwise the generated icon */
  const logoIcon = await buildLogoIcon(tenant, size);
  if (logoIcon) return res.set('Cache-Control', 'public, max-age=86400').type(logoIcon.type).send(logoIcon.data);

  res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(buildIcon(size, color));
});

/* Privacy policy of a turf website (linked from its footer and its login and register forms).
   On a turf's own subdomain it is /privacy, otherwise /turf/<slug>/privacy. */
app.get(
  ['/privacy', '/turf/:slug/privacy'],
  asyncHandler(async (req, res) => {
    const tenant = req.publicTenant || (await getPublicTenant(req.params.slug));

    /* On the main SquareTurf site (no turf) this is the policy for turf owners */
    if (!tenant && !req.params.slug) {
      return res.render('privacy-owners', {
        title: 'Privacy policy',
        supportEmail: process.env.SUPPORT_EMAIL || '',
        updated: 'December 2026'
      });
    }
    if (!tenant) return renderError(res, 404, 'Page not found', 'This turf website is unavailable.');

    res.render('privacy', {
      title: `Privacy policy | ${tenant.name}`,
      tenant,
      theme: themeFor(tenant.theme),
      homeUrl: pwaBaseFor(req, tenant) || '/',
      embed: req.query.embed === '1', // shown inside the turf page's popup: no "Back" link
      updated: 'December 2026'
    });
  })
);

/* Old booking link: send visitors to the booking section of the turf page */
app.get('/book/:slug', (req, res) => {
  res.redirect(`/turf/${encodeURIComponent(req.params.slug)}#booking`);
});

app.get(
  '/pricing',
  asyncHandler(async (req, res) => {
    const plans = await Plan.find({ active: true }).sort({ price: 1 }).lean();
    res.render('pricing', { title: 'Pricing', plans });
  })
);

/* =========================================================
   PUBLIC BOOKING API
========================================================= */

app.get(
  '/api/public/:slug/availability',
  asyncHandler(async (req, res) => {
    const tenant = await getPublicTenant(req.params.slug);
    if (!tenant) return res.status(404).json({ message: 'Turf not found.' });

    const date = String(req.query.date || '');

    if (!isValidDateString(date)) {
      return res.status(400).json({ message: 'Please select a valid date.' });
    }
    if (date < getLocalDateString()) {
      return res.status(400).json({ message: 'Past dates cannot be booked.' });
    }

    const blocks = await getBlocksOn(tenant, date);

    res.set('Cache-Control', 'no-store'); // always fresh: the page polls this to show live changes
    res.json({
      date,
      slots: await getAvailability(tenant, date, blocks),
      notices: isOperatingDay(tenant, date) ? blocks.map(blockView) : [] // reasons to show above the slots
    });
  })
);

/* Each selected hour is saved as its own pending booking */
app.post(
  '/public-booking/:slug',
  asyncHandler(async (req, res) => {
    const tenant = await getPublicTenant(req.params.slug);
    if (!tenant) return res.status(404).json({ message: 'Turf not found.' });

    const { date, slots } = req.body;

    /* A logged-in customer's saved details are used, so nothing is asked again */
    const customer = await getSessionCustomer(req, tenant);
    const contact = customer
      ? {
          customer: customer._id,
          customerName: customer.name,
          customerPhone: customer.phone,
          customerEmail: customer.email
        }
      : {
          customer: null,
          customerName: String(req.body.customerName || '').trim(),
          customerPhone: String(req.body.customerPhone || '').trim(),
          customerEmail: String(req.body.customerEmail || '').trim().toLowerCase()
        };

    if (
      !contact.customerName ||
      !contact.customerPhone ||
      !date ||
      !Array.isArray(slots) ||
      !slots.length
    ) {
      return res.status(400).json({
        message: 'Please select at least one slot and complete your details.'
      });
    }
    if (slots.length > MAX_SLOTS_PER_REQUEST) {
      return res.status(400).json({
        message: `You can select a maximum of ${MAX_SLOTS_PER_REQUEST} slots.`
      });
    }
    if (!isValidDateString(date)) {
      return res.status(400).json({ message: 'Please select a valid date.' });
    }
    if (date < getLocalDateString()) {
      return res.status(400).json({ message: 'Past dates cannot be booked.' });
    }
    if (!isOperatingDay(tenant, date)) {
      return res.status(400).json({ message: 'The turf is closed on that day. Please choose another date.' });
    }

    const selected = normalizeSlots(slots);
    if (!selected.length) {
      return res.status(400).json({ message: 'Please select valid hourly slots.' });
    }

    const validKeys = new Set(
      makeHourlySlots(tenant.openingTime, tenant.closingTime).map(slotKey)
    );
    if (!selected.every((slot) => validKeys.has(slotKey(slot)))) {
      return res.status(400).json({ message: 'One or more selected slots are invalid.' });
    }

    /* Times the owner has blocked cannot be booked, even if the page was opened before the block was added */
    const blocks = await getBlocksOn(tenant, date);
    for (const slot of selected) {
      const block = blocks.find((item) => blocksSlot(item, date, slot));
      if (block) {
        return res.status(409).json({
          message: `The slot ${slot.startTime} - ${slot.endTime} is not available (${block.reason}). Please choose another time.`
        });
      }
    }

    const existing = await Booking.find({
      tenant: tenant._id,
      date,
      status: { $in: ACTIVE_BOOKING_STATUSES }
    })
      .select('startTime endTime')
      .lean();

    const conflict = selected.find((slot) => existing.some((booking) => overlaps(booking, slot)));
    if (conflict) {
      return res.status(409).json({
        message: `The slot ${conflict.startTime} - ${conflict.endTime} is no longer available. Please select your slots again.`
      });
    }

    /* Coupon: checked first so a bad code is refused before anything is saved */
    const prices = selected.map((slot) => priceForSlot(tenant, date, slot.startTime)); // each hour can have its own price
    const subtotal = prices.reduce((sum, price) => sum + price, 0);
    const couponCode = coupons.normalizeCode(req.body.couponCode);
    let applied = null;

    if (couponCode) {
      applied = await coupons.check(tenant, couponCode, { subtotal, phone: contact.customerPhone });
      if (!applied.ok) return res.status(400).json({ message: applied.message, couponError: true });
    }

    const requestId = bookingMail.newRequestId();
    const bookingCode = await nextBookingCode(tenant); // e.g. ST110-141226-01, one for the whole request

    /* The use is taken before the bookings are saved, and given back if saving fails */
    let reservation = null;
    if (applied) {
      reservation = await coupons.reserve(tenant, applied.coupon, {
        phone: contact.customerPhone, subtotal, discount: applied.discount, bookingCode
      });
      if (!reservation.ok) return res.status(409).json({ message: reservation.message, couponError: true });
    }

    /* The discount is shared over the hours, so every amount (emails, dashboard, revenue) is the price paid */
    const amounts = applied ? coupons.splitDiscount(prices, applied.discount) : prices;

    let created;
    try {
      created = await Booking.insertMany(
        selected.map((slot, i) => ({
          tenant: tenant._id,
          requestId,
          bookingCode,
          ...contact,
          date,
          startTime: slot.startTime,
          endTime: slot.endTime,
          amount: amounts[i],
          paymentStatus: 'unpaid',
          status: 'pending'
        }))
      );
    } catch (error) {
      if (reservation) await coupons.release(reservation.id);
      throw error;
    }

    /* Emails: the owner gets Confirm / Paid / Cancel / Unpaid buttons, the customer gets a summary.
       Awaited here because on Vercel the function stops as soon as the response is sent. */
    try {
      const owner = await User.findById(tenant.owner).select('email').lean();
      await bookingMail.sendRequestEmails({
        tenant,
        ownerEmails: [tenant.email || (owner && owner.email)], // the contact email the owner gave at registration
        bookings: created,
        requestId,
        origin: `${req.protocol}://${req.get('host')}`
      });
    } catch (error) {
      console.error('[mail] booking request emails failed:', error.message);
    }

    const count = selected.length;
    const discount = applied ? applied.discount : 0;
    const totalAmount = subtotal - discount;

    res.json({
      message: `${count} ${count === 1 ? 'slot' : 'slots'} booking request sent. The turf owner will contact you for confirmation.`,
      bookingCode,
      slots: selected,
      totalSlots: count,
      subtotal,
      discount,
      couponCode: applied ? applied.coupon.code : '',
      totalAmount
    });
  })
);

/* =========================================================
   OFFERS & COUPONS (public turf website)
========================================================= */

const couponLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });

/* Offers listed on the website */
app.get(
  '/api/public/:slug/coupons',
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    res.json({ offers: await coupons.publicOffers(req.turf) });
  })
);

/* "Apply" button: the price is worked out here from the slots, never taken from the browser */
app.post(
  '/api/public/:slug/coupons/validate',
  couponLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const tenant = req.turf;
    const { date, slots } = req.body;

    if (!isValidDateString(date) || !Array.isArray(slots) || !slots.length || slots.length > MAX_SLOTS_PER_REQUEST) {
      return res.status(400).json({ message: 'Choose your slots first, then apply the coupon.' });
    }
    const selected = normalizeSlots(slots);
    const validKeys = new Set(makeHourlySlots(tenant.openingTime, tenant.closingTime).map(slotKey));
    if (!selected.length || !selected.every((slot) => validKeys.has(slotKey(slot)))) {
      return res.status(400).json({ message: 'Choose your slots first, then apply the coupon.' });
    }

    const customer = await getSessionCustomer(req, tenant);
    const phone = customer ? customer.phone : String(req.body.phone || '').trim();

    const subtotal = selected.reduce((sum, slot) => sum + priceForSlot(tenant, date, slot.startTime), 0);
    const result = await coupons.check(tenant, req.body.code, { subtotal, phone });
    if (!result.ok) return res.status(400).json({ message: result.message });

    res.json({
      code: result.coupon.code,
      text: coupons.discountText(result.coupon),
      subtotal,
      discount: result.discount,
      total: subtotal - result.discount
    });
  })
);

/* =========================================================
   CUSTOMER ACCOUNTS (public turf website)
   Register with name, email and phone. Log in with the phone number only.
========================================================= */

app.post(
  '/api/public/:slug/customer/register',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 100);
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = normalizePhone(req.body.phone);

    if (!name || !email || !String(req.body.phone || '').trim()) {
      return res.status(400).json({ message: 'Please enter your name, email and phone number.' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'Please enter a valid email address.' });
    }
    if (!phone) {
      return res.status(400).json({ message: 'Please enter a valid 10-digit phone number.' });
    }

    const alreadyRegistered = () =>
      res.status(409).json({
        message: 'This number is already registered. Please log in instead.',
        code: 'exists'
      });

    if (await Customer.exists({ tenant: req.turf._id, phone })) return alreadyRegistered();

    try {
      const customer = await Customer.create({ tenant: req.turf._id, name, email, phone });

      setSessionCustomer(req, req.turf, customer);
      res.status(201).json({ customer: toCustomerView(customer) });
    } catch (error) {
      if (error.code === 11000) return alreadyRegistered(); // two sign-ups at the same moment
      throw error;
    }
  })
);

app.post(
  '/api/public/:slug/customer/login',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const phone = normalizePhone(req.body.phone);

    if (!phone) {
      return res.status(400).json({ message: 'Please enter a valid 10-digit phone number.' });
    }

    const customer = await Customer.findOne({ tenant: req.turf._id, phone }).lean();

    if (!customer) {
      return res.status(404).json({
        message: 'No account found for this number. Please register.',
        code: 'not_found'
      });
    }

    /* Deactivated: the customer must choose to reactivate (the website asks and sends reactivate: true) */
    if (customer.active === false) {
      if (req.body.reactivate !== true) {
        return res.status(403).json({
          message: 'This account is deactivated. You can reactivate it and log in.',
          code: 'deactivated'
        });
      }
      await Customer.updateOne({ _id: customer._id }, { active: true, deactivatedAt: null });
    }

    setSessionCustomer(req, req.turf, customer);
    res.json({ customer: toCustomerView(customer) });
  })
);

app.post(
  '/api/public/:slug/customer/logout',
  loadPublicTurf,
  (req, res) => {
    clearSessionCustomer(req, req.turf);
    res.json({ ok: true });
  }
);

/* Deactivate: the account is switched off and the customer is logged out. Bookings and reviews stay.
   Logging in again (and choosing Reactivate) switches it back on. */
app.post(
  '/api/public/:slug/customer/deactivate',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const customer = await getSessionCustomer(req, req.turf);

    if (!customer) return res.status(401).json({ message: 'Please log in first.' });

    await Customer.updateOne({ _id: customer._id }, { active: false, deactivatedAt: new Date() });
    clearSessionCustomer(req, req.turf);

    res.json({ ok: true });
  })
);

/* Delete: the account and the customer's reviews are removed for good. The turf keeps its past bookings
   (dates, hours and amounts are its accounts) but the name, phone and email on them are erased.
   Upcoming bookings must be cancelled first. */
app.post(
  '/api/public/:slug/customer/delete',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const customer = await getSessionCustomer(req, req.turf);

    if (!customer) return res.status(401).json({ message: 'Please log in first.' });

    /* Typing the phone number is the confirmation, so a stray tap cannot delete an account */
    if (normalizePhone(req.body.phone) !== customer.phone) {
      return res.status(400).json({ message: 'Type your phone number exactly to confirm.' });
    }

    const bookings = await Booking.find({
      tenant: req.turf._id,
      customer: customer._id,
      status: { $in: ['pending', 'confirmed'] }
    })
      .select('date startTime endTime status')
      .lean();
    const upcoming = bookings.filter(isUpcomingActive);

    if (upcoming.length) {
      return res.status(409).json({
        message:
          `You have ${upcoming.length} upcoming booking${upcoming.length === 1 ? '' : 's'}. ` +
          'Cancel them in My bookings first (or contact the turf for paid ones), then delete your account.',
        code: 'upcoming_bookings'
      });
    }

    await Promise.all([
      Booking.updateMany(
        { tenant: req.turf._id, customer: customer._id },
        { $set: { customer: null, customerName: 'Deleted customer', customerPhone: '-', customerEmail: '' } }
      ),
      Review.deleteMany({ tenant: req.turf._id, customer: customer._id })
    ]);
    await Customer.deleteOne({ _id: customer._id, tenant: req.turf._id });

    clearSessionCustomer(req, req.turf);
    res.json({ ok: true });
  })
);

/* A customer may cancel their own booking while it is active, not yet started and not paid.
   (A paid booking may need a refund, so the turf owner cancels those.) */
const isUpcomingActive = (booking) => {
  if (!['pending', 'confirmed'].includes(booking.status)) return false;

  const today = getLocalDateString();
  return booking.date > today || (booking.date === today && booking.startTime > getLocalTimeString());
};
const canCustomerCancel = (booking) => isUpcomingActive(booking) && booking.paymentStatus !== 'paid';

/* The logged-in customer's booking history on this turf */
app.get(
  '/api/public/:slug/customer/bookings',
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const customer = await getSessionCustomer(req, req.turf);

    if (!customer) {
      return res.status(401).json({ message: 'Please log in to see your bookings.' });
    }

    await settleBookingStatuses({ tenant: req.turf._id, customer: customer._id });
    const bookings = await Booking.find({ tenant: req.turf._id, customer: customer._id }).lean();
    const sessions = groupConsecutive(bookings).map((session) => ({
      ...session,
      canCancel: canCustomerCancel(session),
      paidLocked: isUpcomingActive(session) && session.paymentStatus === 'paid' // paid: the turf must cancel it
    }));

    res.set('Cache-Control', 'no-store');
    res.json({
      bookings: sessions,
      totals: {
        bookings: sessions.length,
        hours: sessions.reduce((total, session) => total + session.hours, 0)
      }
    });
  })
);

/* The logged-in customer cancels one of their own bookings (all the hours of one session) */
app.post(
  '/api/public/:slug/customer/bookings/cancel',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    const customer = await getSessionCustomer(req, req.turf);

    if (!customer) {
      return res.status(401).json({ message: 'Please log in to cancel a booking.' });
    }

    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];

    if (!ids.length || ids.length > 24 || !ids.every((id) => mongoose.isValidObjectId(id))) {
      return res.status(400).json({ message: 'Booking not found.' });
    }

    /* Only this customer's own bookings on this turf can be found here */
    const bookings = await Booking.find({ _id: { $in: ids }, tenant: req.turf._id, customer: customer._id }).lean();

    if (bookings.length !== ids.length) {
      return res.status(404).json({ message: 'Booking not found.' });
    }
    if (bookings.every((b) => b.status === 'cancelled')) {
      return res.status(409).json({ message: 'This booking is already cancelled.' });
    }
    if (bookings.some((b) => b.paymentStatus === 'paid')) {
      return res.status(409).json({ message: 'This booking is already paid. Please contact the turf to cancel it.' });
    }
    if (!bookings.every(canCustomerCancel)) {
      return res.status(409).json({ message: 'This booking can no longer be cancelled online.' });
    }

    /* The filter repeats the rules, so a change by the owner a moment ago is not overwritten */
    const result = await Booking.updateMany(
      {
        _id: { $in: bookings.map((b) => b._id) },
        customer: customer._id,
        status: { $in: ['pending', 'confirmed'] },
        paymentStatus: { $ne: 'paid' }
      },
      { status: 'cancelled' }
    );

    if (!result.modifiedCount) {
      return res.status(409).json({ message: 'This booking can no longer be cancelled online.' });
    }

    res.json({ cancelled: result.modifiedCount });
  })
);

/* =========================================================
   REVIEWS (public turf website)
   Anyone can read them. A logged-in customer can review once their booking is confirmed.
========================================================= */

/* "Asha Kulkarni" becomes "Asha K." so full names are not shown publicly */
function reviewerName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Customer';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : parts[0];
}

/* A customer may review after at least one confirmed or completed booking on a day that has started */
const hasPlayed = (tenantId, customerId) =>
  Booking.exists({
    tenant: tenantId,
    customer: customerId,
    status: { $in: ['confirmed', 'completed'] },
    date: { $lte: getLocalDateString() }
  });

app.get(
  '/api/public/:slug/reviews',
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    if (req.turf.showReviews === false) return res.status(404).json({ message: 'Reviews are turned off.' });

    const tenantId = req.turf._id;
    const customer = await getSessionCustomer(req, req.turf);

    const [counts, list, mine, eligible] = await Promise.all([
      Review.aggregate([
        { $match: { tenant: tenantId, hidden: false } },
        { $group: { _id: '$rating', count: { $sum: 1 } } }
      ]),
      Review.find({ tenant: tenantId, hidden: false }).sort({ createdAt: -1 }).limit(30).lean(),
      customer ? Review.findOne({ tenant: tenantId, customer: customer._id }).lean() : null,
      customer ? hasPlayed(tenantId, customer._id) : false
    ]);

    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    counts.forEach((row) => { breakdown[row._id] = row.count; });

    const total = Object.values(breakdown).reduce((sum, n) => sum + n, 0);
    const points = Object.entries(breakdown).reduce((sum, [stars, n]) => sum + Number(stars) * n, 0);

    res.set('Cache-Control', 'no-store');
    res.json({
      summary: { count: total, average: total ? Math.round((points / total) * 10) / 10 : 0, breakdown },
      reviews: list.map((review) => ({
        name: reviewerName(review.customerName),
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt
      })),
      loggedIn: Boolean(customer),
      canReview: Boolean(eligible),
      mine: mine ? { rating: mine.rating, comment: mine.comment } : null
    });
  })
);

app.post(
  '/api/public/:slug/reviews',
  customerLimiter,
  loadPublicTurf,
  asyncHandler(async (req, res) => {
    if (req.turf.showReviews === false) return res.status(403).json({ message: 'Reviews are turned off.' });

    const customer = await getSessionCustomer(req, req.turf);

    if (!customer) {
      return res.status(401).json({ message: 'Please log in to write a review.' });
    }

    const rating = Number(req.body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'Please choose a rating from 1 to 5 stars.' });
    }

    if (!(await hasPlayed(req.turf._id, customer._id))) {
      return res.status(403).json({ message: 'You can write a review after one of your bookings is confirmed.' });
    }

    const comment = String(req.body.comment || '').trim().slice(0, 500);
    const now = new Date();

    /* One review per customer: writing again edits it */
    await Review.findOneAndUpdate(
      { tenant: req.turf._id, customer: customer._id },
      {
        $set: { rating, comment, customerName: customer.name, updatedAt: now },
        $setOnInsert: { createdAt: now, hidden: false }
      },
      { upsert: true }
    );

    res.json({ message: 'Thank you for your review.' });
  })
);

/* =========================================================
   AUTHENTICATION
========================================================= */

app.get('/register', (req, res) => {
  if (req.session.userId) return res.redirect('/onboarding');

  res.render('register', { title: 'Create account', error: null, values: {} });
});

/* Step 1 of sign-up: create the account, then verify the email at /onboarding/verify */
app.post(
  '/register',
  asyncHandler(async (req, res) => {
    const values = {
      name: String(req.body.name || '').trim().slice(0, 100),
      email: String(req.body.email || '').trim().toLowerCase(),
      phone: String(req.body.phone || '').trim()
    };
    const password = String(req.body.password || '');

    const fail = (status, error) =>
      res.status(status).render('register', { title: 'Create account', error, values });

    if (!values.name || !values.email || !values.phone || !password) {
      return fail(400, 'Please fill all fields.');
    }
    if (!isValidEmail(values.email)) {
      return fail(400, 'Please enter a valid email address.');
    }

    const phone = normalizePhone(values.phone);
    if (!phone) {
      return fail(400, 'Please enter a valid 10-digit phone number.');
    }
    if (password.length < 8) {
      return fail(400, 'Password must be at least 8 characters.');
    }
    if (await User.exists({ email: values.email })) {
      return fail(400, 'An account with this email already exists. Please log in.');
    }

    let user;
    try {
      user = await User.create({
        name: values.name,
        email: values.email,
        phone,
        passwordHash: await bcrypt.hash(password, 12),
        role: 'owner',
        emailVerified: false // set to true once the owner enters the code sent by email
      });
    } catch (error) {
      if (error.code === 11000) return fail(400, 'An account with this email already exists. Please log in.');
      throw error;
    }

    await startEmailVerification(user);

    req.session.userId = user._id.toString();
    res.redirect('/onboarding/verify');
  })
);

app.get('/login', (req, res) => {
  const notice = req.query.reset === '1' ? 'Your password was changed. Log in with your new password.' : null;
  res.render('login', { title: 'Login', error: null, notice });
});

app.post(
  '/login',
  asyncHandler(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const fail = (status, error) => res.status(status).render('login', { title: 'Login', error });

    if (!email || !password) {
      return fail(400, 'Please enter your email and password.');
    }

    const user = await User.findOne({ email });
    const passwordMatches = user && (await bcrypt.compare(password, user.passwordHash));

    if (!passwordMatches) {
      /* Not an owner: this may be a staff member. They log in here too, with their own email and password. */
      const staff = await Staff.findOne({ email });
      if (staff && staff.active && (await bcrypt.compare(password, staff.passwordHash))) {
        const owner = await User.findOne({ _id: staff.owner, tenant: staff.tenant, role: 'owner' }).select('_id');
        if (owner) {
          req.session.userId = owner._id.toString(); // owner pages keep working; the staff gate limits them
          req.session.staffId = staff._id.toString();
          req.session.staffAt = Date.now();
          staff.lastLoginAt = new Date();
          await staff.save();
          await logActivity(staff, { action: 'login', label: 'Logged in', ip: req.ip });
          return res.redirect(landingFor(staff.permissions));
        }
      }
      return fail(401, 'Invalid email or password.');
    }

    delete req.session.staffId; // an owner logging in on a browser a staff member used
    delete req.session.staffAt;
    req.session.userId = user._id.toString();

    if (user.role === 'admin') return res.redirect('/admin');

    /* Owners who have not finished sign-up go back to where they stopped */
    const tenant = user.tenant ? await Tenant.findById(user.tenant).lean() : null;
    res.redirect(nextStepPath(user, tenant) || '/dashboard');
  })
);

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

/* =========================================================
   OWNER DASHBOARD
========================================================= */

app.get(
  '/dashboard',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const tenant = req.user.tenant;

    await settleBookingStatuses({ tenant: tenant._id });
    const bookings = await Booking.find({ tenant: tenant._id }).lean();

    /* Expired requests never became real bookings, so they stay out of the numbers and charts */
    const analytics = buildAnalytics(bookings.filter((b) => b.status !== 'expired'), {
      range: req.query.range,
      today: getLocalDateString(),
      nowTime: getLocalTimeString(),
      openingTime: tenant.openingTime,
      closingTime: tenant.closingTime
    });

    /* The "Needs attention" boxes filter the list below them: pending requests, or confirmed bookings still to be played */
    const listView = ['pending', 'upcoming'].includes(req.query.view) ? req.query.view : '';
    const bySlot = (a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`);
    const pendingList = bookings.filter((b) => b.status === 'pending').sort(bySlot);
    const upcomingList = bookings.filter((b) => b.status === 'confirmed').sort(bySlot);

    const recentBookings =
      listView === 'pending' ? pendingList.slice(0, 50)
      : listView === 'upcoming' ? upcomingList.slice(0, 50)
      : [...bookings].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 8);

    res.render('dashboard', {
      title: 'Owner Dashboard',
      tenant,
      total: bookings.length,
      analytics,
      recentBookings,
      listView,
      viewCounts: { pending: pendingList.length, upcoming: upcomingList.length },
      nowInfo: istNow()
    });
  })
);

/* =========================================================
   WEBSITE SETTINGS (owner edits everything from sign-up: routes/settings.js)
========================================================= */

app.use('/dashboard/website', settingsRouter);
app.use('/dashboard/blocks', blocksRouter);
app.use('/dashboard/hero', heroRouter);
app.use('/dashboard/reviews', reviewsRouter);
app.use('/dashboard/chat-button', chatButtonRouter);
app.use('/dashboard/template', templateRouter);
app.use('/dashboard/customers', customersRouter);
app.use('/dashboard/staff', staffRouter);
app.use('/dashboard/profile', profileRouter);
app.use('/dashboard/offers', offersRouter);
app.use(passwordResetRouter);

/* =========================================================
   BOOKING EMAIL BUTTONS (Confirm / Paid / Cancel / Unpaid)
   The owner opens a link from the email, checks the details and taps once to confirm the action.
   Links are signed (utils/bookingEmails.js), so no login is needed.
========================================================= */

const bookingActionLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 60 });

async function loadBookingRequest(requestId, token) {
  if (!/^[a-f0-9]{24}$/.test(String(requestId)) || !bookingMail.tokenIsValid(requestId, token)) return null;

  await settleBookingStatuses({ requestId });
  const bookings = await Booking.find({ requestId }).sort({ date: 1, startTime: 1 });
  if (!bookings.length) return null;

  const tenant = await Tenant.findById(bookings[0].tenant).lean();
  return tenant ? { bookings, tenant } : null;
}

/* Changes the whole request. Returns a message for the page, and sends the "confirmed" email when it applies. */
async function applyBookingAction(action, bookings, tenant) {
  const ids = (list) => list.map((b) => b._id);

  if (action === 'confirm') {
    const targets = bookings.filter((b) => (b.status === 'pending' || b.status === 'cancelled') && !slotEnded(b));
    if (!targets.length) {
      return bookings.some((b) => slotEnded(b) && b.status !== 'completed')
        ? { error: 'This slot has already passed, so it can no longer be confirmed.' }
        : { message: 'Already confirmed. Nothing to change.' };
    }

    /* A cancelled request can only be reopened if nobody else took the time meanwhile */
    for (const booking of targets.filter((b) => b.status === 'cancelled')) {
      const clash = await Booking.exists({
        _id: { $nin: ids(bookings) },
        tenant: tenant._id,
        date: booking.date,
        status: { $in: ACTIVE_BOOKING_STATUSES },
        startTime: { $lt: booking.endTime },
        endTime: { $gt: booking.startTime }
      });
      if (clash) return { error: 'Another booking already uses one of these times, so it cannot be confirmed.' };
    }

    await Booking.updateMany({ _id: { $in: ids(targets) } }, { status: 'confirmed' });
    return { message: 'Booking confirmed. The customer has been emailed.', sendConfirmed: true };
  }

  if (action === 'cancel') {
    const targets = bookings.filter((b) => b.status === 'pending' || b.status === 'confirmed');
    if (!targets.length) return { message: 'Nothing to cancel.' };
    await Booking.updateMany({ _id: { $in: ids(targets) } }, { status: 'cancelled' });
    return { message: 'Booking cancelled. The time is free again.' };
  }

  if (action === 'paid') {
    await Booking.updateMany({ _id: { $in: ids(bookings) } }, { paymentStatus: 'paid', paidAt: new Date() });
    return { message: 'Marked as paid.' };
  }

  await Booking.updateMany({ _id: { $in: ids(bookings) } }, { paymentStatus: 'unpaid', paidAt: null });
  return { message: 'Marked as unpaid.' };
}

async function renderBookingAction(res, { requestId, token, action, status = 200, message = null, error = null }) {
  const found = await loadBookingRequest(requestId, token);
  if (!found) return renderError(res, 403, 'Link not valid', 'This booking link is not valid or the booking no longer exists.');

  const { bookings, tenant } = found;
  const info = bookingMail.summarize(bookings);

  res.status(status).render('booking-action', {
    title: 'Booking request',
    tenant,
    token,
    requestId,
    bookingCode: bookings[0].bookingCode || '',
    action,
    actions: bookingMail.ACTIONS,
    message,
    error,
    customer: { name: bookings[0].customerName, phone: bookings[0].customerPhone, email: bookings[0].customerEmail },
    info,
    status: bookingMail.statusText(bookings),
    payment: bookingMail.paymentText(bookings)
  });
}

/* Does the action, emails the customer when a booking was just confirmed, and shows the result page */
async function performBookingAction(res, requestId, token, action) {
  const found = await loadBookingRequest(requestId, token);
  if (!found) return renderError(res, 403, 'Link not valid', 'This booking link is not valid or the booking no longer exists.');

  const result = await applyBookingAction(action, found.bookings, found.tenant);

  if (result.sendConfirmed) {
    const fresh = await Booking.find({ requestId }).sort({ date: 1, startTime: 1 }).lean();
    await bookingMail.sendConfirmedEmail({ tenant: found.tenant, bookings: fresh });
  }

  await renderBookingAction(res, { requestId, token, action, message: result.message || null, error: result.error || null, status: result.error ? 409 : 200 });
}

/* Clicking an email button does the action straight away. Cancel asks first: some email programs open every link
   in a message to scan it, and that must never cancel a booking by itself. */
app.get(
  '/booking-action/:requestId/:action',
  bookingActionLimiter,
  asyncHandler(async (req, res) => {
    const action = bookingMail.ACTIONS[req.params.action] ? req.params.action : 'confirm';
    res.set('Cache-Control', 'no-store');

    if (action === 'cancel') {
      return renderBookingAction(res, { requestId: req.params.requestId, token: req.query.t, action });
    }
    await performBookingAction(res, req.params.requestId, req.query.t, action);
  })
);

/* Buttons on the result page (and the Cancel confirmation) */
app.post(
  '/booking-action/:requestId/:action',
  bookingActionLimiter,
  asyncHandler(async (req, res) => {
    if (!bookingMail.ACTIONS[req.params.action]) return renderError(res, 400, 'Not valid', 'This action is not valid.');
    await performBookingAction(res, req.params.requestId, req.body.t, req.params.action);
  })
);

/* =========================================================
   OWNER BOOKINGS
========================================================= */

app.get(
  '/dashboard/bookings',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const tenant = await Tenant.findById(req.user.tenant._id).lean();

    await settleBookingStatuses({ tenant: tenant._id });

    const bookings = await Booking.find({ tenant: tenant._id })
      .sort({ date: -1, startTime: 1 })
      .lean();

    res.render('bookings', { title: 'Bookings', tenant, bookings, nowInfo: istNow() });
  })
);

/* Manual (walk-in or phone) booking, confirmed straight away */
app.post(
  '/dashboard/bookings',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const { customerName, customerPhone, customerEmail, date, startTime, endTime, amount, notes } =
      req.body;

    if (!customerName || !customerPhone || !date || !startTime || !endTime) {
      return renderError(res, 400, 'Invalid booking', 'Please fill all required booking fields.');
    }
    if (!isValidDateString(date) || !isValidTime(startTime) || !(isValidTime(endTime) || endTime === '24:00')) { // 24:00 = midnight, for turfs open 24 hours
      return renderError(res, 400, 'Invalid booking', 'The date or time is not valid.');
    }
    if (endTime <= startTime) {
      return renderError(res, 400, 'Invalid booking', 'End time must be after start time.');
    }

    const tenant = await Tenant.findById(req.user.tenant._id);

    if (!tenant) {
      return renderError(res, 404, 'Turf not found', 'Your turf could not be found.');
    }

    const clash = await Booking.exists({
      tenant: tenant._id,
      date,
      status: { $in: ACTIVE_BOOKING_STATUSES },
      startTime: { $lt: endTime },
      endTime: { $gt: startTime }
    });

    if (clash) {
      return renderError(res, 409, 'Slot unavailable', 'This time slot is already booked.');
    }

    const blockedBy = (await getBlocksOn(tenant, date)).find((item) => blocksSlot(item, date, { startTime, endTime }));
    if (blockedBy) {
      return renderError(res, 409, 'Time is blocked', `This time is blocked (${blockedBy.reason}, ${describeBlock(blockedBy)}). Remove the block in Blocked slots first.`);
    }

    const parsedAmount = Number(amount);

    await Booking.create({
      tenant: tenant._id,
      bookingCode: await nextBookingCode(tenant),
      customerName: String(customerName).trim(),
      customerPhone: String(customerPhone).trim(),
      customerEmail: customerEmail ? String(customerEmail).trim().toLowerCase() : '',
      date,
      startTime,
      endTime,
      amount: Number.isFinite(parsedAmount) ? parsedAmount : priceForSlot(tenant, date, startTime),
      paymentStatus: 'unpaid',
      status: 'confirmed',
      notes: notes ? String(notes).trim() : ''
    });

    res.redirect('/dashboard/bookings');
  })
);

app.post(
  '/dashboard/bookings/:id/status',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const { status } = req.body;

    if (!BOOKING_STATUSES.includes(status)) {
      return renderError(res, 400, 'Invalid status', 'The selected booking status is invalid.');
    }

    const booking = await Booking.findOne({
      _id: req.params.id,
      tenant: req.user.tenant._id
    });

    if (!booking) {
      return renderError(res, 404, 'Booking not found', 'The booking could not be found.');
    }

    /* A finished slot cannot be confirmed or reopened */
    if (ACTIVE_BOOKING_STATUSES.includes(status) && slotEnded(booking)) {
      return renderError(res, 400, 'Slot already ended', 'This slot has already ended, so it can no longer be confirmed or reopened.');
    }

    /* Bringing a booking back must not clash with another active booking */
    const becomesActive =
      ACTIVE_BOOKING_STATUSES.includes(status) && !ACTIVE_BOOKING_STATUSES.includes(booking.status);

    if (becomesActive) {
      const clash = await Booking.exists({
        _id: { $ne: booking._id },
        tenant: booking.tenant,
        date: booking.date,
        status: { $in: ACTIVE_BOOKING_STATUSES },
        startTime: { $lt: booking.endTime },
        endTime: { $gt: booking.startTime }
      });

      if (clash) {
        return renderError(
          res,
          409,
          'Slot unavailable',
          'Another active booking already uses this time, so this booking cannot be reopened.'
        );
      }
    }

    const wasConfirmed = booking.status === 'confirmed';
    booking.status = status;
    await booking.save();

    /* Confirmed from the dashboard: email the customer once every active slot of the request is confirmed */
    if (status === 'confirmed' && !wasConfirmed) {
      try {
        const group = booking.requestId ? await Booking.find({ requestId: booking.requestId }).lean() : [booking.toObject()];
        const open = group.filter((b) => b.status !== 'cancelled');
        if (open.every((b) => b.status === 'confirmed' || b.status === 'completed')) {
          await bookingMail.sendConfirmedEmail({ tenant: req.user.tenant, bookings: group });
        }
      } catch (error) {
        console.error('[mail] confirmation email failed:', error.message);
      }
    }

    if (wantsJson(res)) {
      const words = { confirmed: 'Booking confirmed.', cancelled: 'Booking cancelled.', pending: 'Booking moved back to pending.', completed: 'Booking marked completed.' };
      return res.json({ ok: true, message: words[status] || 'Booking updated.' });
    }
    res.redirect(getReturnPath(req.body.returnTo));
  })
);

/* Mark a booking paid or unpaid (payment gateway comes later) */
app.post(
  '/dashboard/bookings/:id/payment',
  requireAuth,
  requireOwner,
  asyncHandler(async (req, res) => {
    const paid = req.body.paymentStatus === 'paid';

    const booking = await Booking.findOneAndUpdate(
      { _id: req.params.id, tenant: req.user.tenant._id },
      { paymentStatus: paid ? 'paid' : 'unpaid', paidAt: paid ? new Date() : null }
    );

    if (!booking) {
      return renderError(res, 404, 'Booking not found', 'The booking could not be found.');
    }

    if (wantsJson(res)) return res.json({ ok: true, message: paid ? 'Marked as paid.' : 'Marked as unpaid.' });
    res.redirect(getReturnPath(req.body.returnTo));
  })
);

/* =========================================================
   ADMIN
========================================================= */

const PLAN_NAMES = ['basic', 'standard', 'premium'];
const DAY_MS_ADMIN = 24 * 60 * 60 * 1000;

const oidFromDate = (date) => mongoose.Types.ObjectId.createFromTime(Math.floor(date.getTime() / 1000));
const oidDate = (id) => (id ? new mongoose.Types.ObjectId(id).getTimestamp() : null);

/* Everything the admin page and the CSV export show, with the same filters */
async function loadAdminData(query = {}) {
  const q = String(query.q || '').trim().toLowerCase().slice(0, 80);
  const status = SUBSCRIPTION_STATUSES.includes(query.status) ? query.status : '';
  const pub = ['yes', 'no'].includes(query.pub) ? query.pub : '';
  const now = new Date();
  const weekAgo = oidFromDate(new Date(now.getTime() - 7 * DAY_MS_ADMIN));

  // every turf needs a number for its booking IDs: give one to turfs that have none yet, oldest first
  const unnumbered = await Tenant.find({ $or: [{ turfNo: { $exists: false } }, { turfNo: null }] }).sort({ createdAt: 1 }).select('_id').lean();
  for (const t of unnumbered) await ensureTurfNumber(t);

  const [tenantsAll, ownerUsers, bookingTotals, customerTotals, bookingsTotal, bookingsWeek, customersTotal] = await Promise.all([
    Tenant.find().populate('owner', 'name email emailVerified').sort({ createdAt: -1 }).lean(),
    User.find({ role: 'owner' }).select('name email emailVerified').lean(),
    Booking.aggregate([{ $group: { _id: '$tenant', count: { $sum: 1 }, last: { $max: '$_id' } } }]),
    Customer.aggregate([{ $group: { _id: '$tenant', count: { $sum: 1 } } }]),
    Booking.countDocuments(),
    Booking.countDocuments({ _id: { $gte: weekAgo } }),
    Customer.countDocuments()
  ]);

  const bookingBy = new Map(bookingTotals.map((r) => [String(r._id), r]));
  const customerBy = new Map(customerTotals.map((r) => [String(r._id), r.count]));

  tenantsAll.forEach((t) => {
    const b = bookingBy.get(String(t._id));
    t.bookingCount = b ? b.count : 0;
    t.lastBookingAt = b ? oidDate(b.last) : null;
    t.customerCount = customerBy.get(String(t._id)) || 0;
  });

  const soon = new Date(now.getTime() + 7 * DAY_MS_ADMIN);
  const stats = {
    owners: ownerUsers.length,
    turfs: tenantsAll.length,
    published: tenantsAll.filter((t) => t.isPublished).length,
    bookings: bookingsTotal,
    bookingsWeek,
    customers: customersTotal,
    unverified: ownerUsers.filter((u) => u.emailVerified === false).length,
    byStatus: Object.fromEntries(SUBSCRIPTION_STATUSES.map((st) => [st, tenantsAll.filter((t) => t.subscriptionStatus === st).length])),
    trialsEnding: tenantsAll.filter((t) => t.subscriptionStatus === 'trial' && t.trialEndsAt && new Date(t.trialEndsAt) <= soon).length,
    noBookings: tenantsAll.filter((t) => !t.bookingCount).length
  };

  const tenants = tenantsAll.filter((t) => {
    if (status && t.subscriptionStatus !== status) return false;
    if (pub === 'yes' && !t.isPublished) return false;
    if (pub === 'no' && t.isPublished) return false;
    if (q) {
      const hay = `${t.name} ${t.slug} ${t.owner ? t.owner.email : ''} ${t.owner ? t.owner.name : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const withTurf = new Set(tenantsAll.filter((t) => t.owner).map((t) => String(t.owner._id)));
  const owners = ownerUsers
    .map((u) => ({
      ...u,
      joinedAt: oidDate(u._id),
      turf: tenantsAll.find((t) => t.owner && String(t.owner._id) === String(u._id)) || null,
      hasTurf: withTurf.has(String(u._id))
    }))
    .sort((a, b) => b.joinedAt - a.joinedAt);

  return { tenants, owners, stats, filters: { q, status, pub }, now };
}

app.get(
  '/admin',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await loadAdminData(req.query);
    res.render('admin', {
      title: 'Admin',
      ...data,
      statuses: SUBSCRIPTION_STATUSES,
      plans: PLAN_NAMES
    });
  })
);

/* Download the (filtered) turf list as a spreadsheet */
app.get(
  '/admin/export.csv',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { tenants } = await loadAdminData(req.query);
    const cell = (v) => {
      let t = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // stops spreadsheet formulas from running
      return `"${t.replace(/"/g, '""')}"`;
    };
    const rows = [['Turf ID', 'Turf', 'Subdomain', 'Owner', 'Owner email', 'Plan', 'Status', 'Published', 'Trial ends', 'Subscription ends', 'Bookings', 'Customers', 'Created']];
    tenants.forEach((t) =>
      rows.push([
        t.turfNo ? `ST${t.turfNo}` : '', t.name, t.slug, t.owner ? t.owner.name : '', t.owner ? t.owner.email : '', t.plan, t.subscriptionStatus,
        t.isPublished ? 'Yes' : 'No', t.trialEndsAt, t.subscriptionEndsAt, t.bookingCount, t.customerCount, t.createdAt
      ])
    );
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="squareturf-turfs.csv"');
    res.send('﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n'));
  })
);

const backToAdmin = (req) => {
  const back = String(req.body.returnTo || '');
  return back.startsWith('/admin') && !back.startsWith('//') ? back : '/admin';
};

app.post(
  '/admin/tenants/:id/status',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { subscriptionStatus, isPublished, plan } = req.body;

    const tenant = mongoose.isValidObjectId(req.params.id) ? await Tenant.findById(req.params.id) : null;

    if (!tenant) {
      return renderError(res, 404, 'Turf not found', 'The requested turf was not found.');
    }

    if (SUBSCRIPTION_STATUSES.includes(subscriptionStatus)) {
      tenant.subscriptionStatus = subscriptionStatus;
    }

    if (PLAN_NAMES.includes(plan)) {
      tenant.plan = plan;
    }

    if (typeof isPublished !== 'undefined') {
      tenant.isPublished = ['true', 'on', true].includes(isPublished);
    }

    await tenant.save();
    req.session.flash = `Saved changes for ${tenant.name}.`;
    res.redirect(backToAdmin(req));
  })
);

/* Give more time: extend the free trial, or record a payment and renew the subscription */
app.post(
  '/admin/tenants/:id/extend',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const tenant = mongoose.isValidObjectId(req.params.id) ? await Tenant.findById(req.params.id) : null;
    if (!tenant) return renderError(res, 404, 'Turf not found', 'The requested turf was not found.');

    const days = Number(req.body.days);
    const now = Date.now();

    if (req.body.kind === 'trial' && [7, 14, 30].includes(days)) {
      const from = Math.max(now, tenant.trialEndsAt ? new Date(tenant.trialEndsAt).getTime() : 0);
      tenant.trialEndsAt = new Date(from + days * DAY_MS_ADMIN);
      if (['past_due', 'cancelled', 'suspended'].includes(tenant.subscriptionStatus)) tenant.subscriptionStatus = 'trial';
      await tenant.save();
      req.session.flash = `Trial for ${tenant.name} extended by ${days} days.`;
    } else if (req.body.kind === 'subscription' && [30, 365].includes(days)) {
      const from = Math.max(now, tenant.subscriptionEndsAt ? new Date(tenant.subscriptionEndsAt).getTime() : 0);
      tenant.subscriptionEndsAt = new Date(from + days * DAY_MS_ADMIN);
      tenant.subscriptionStatus = 'active';
      await tenant.save();
      req.session.flash = `${tenant.name} is active until ${tenant.subscriptionEndsAt.toDateString()}.`;
    } else {
      req.session.flash = 'Nothing was changed.';
    }

    res.redirect(backToAdmin(req));
  })
);

/* Remove a turf and everything on it. The owner must type the turf's subdomain to confirm. */
app.post(
  '/admin/tenants/:id/delete',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const tenant = mongoose.isValidObjectId(req.params.id) ? await Tenant.findById(req.params.id) : null;
    if (!tenant) return renderError(res, 404, 'Turf not found', 'The requested turf was not found.');

    if (String(req.body.confirmSlug || '').trim() !== tenant.slug) {
      req.session.flash = `Not deleted: the subdomain you typed did not match "${tenant.slug}".`;
      return res.redirect(backToAdmin(req));
    }

    await Promise.all([
      Booking.deleteMany({ tenant: tenant._id }),
      Customer.deleteMany({ tenant: tenant._id }),
      Review.deleteMany({ tenant: tenant._id }),
      SlotBlock.deleteMany({ tenant: tenant._id })
    ]);
    await tenant.deleteOne();

    req.session.flash = `Deleted ${tenant.name} and all of its bookings, customers and reviews.`;
    res.redirect('/admin');
  })
);

/* Confirm an owner's email by hand, for example when the code never arrived */
app.post(
  '/admin/owners/:id/verify',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = mongoose.isValidObjectId(req.params.id) ? await User.findOne({ _id: req.params.id, role: 'owner' }) : null;
    if (!user) return renderError(res, 404, 'Owner not found', 'The requested owner was not found.');

    user.emailVerified = true;
    await user.save();
    req.session.flash = `${user.email} is now marked as verified.`;
    res.redirect(backToAdmin(req));
  })
);

/* =========================================================
   404 AND ERROR HANDLING
========================================================= */

app.use((req, res) => {
  renderError(res, 404, 'Page not found', 'The page you are looking for does not exist.');
});

app.use((error, req, res, next) => {
  console.error('Server error:', error);

  if (res.headersSent) return next(error);

  renderError(res, 500, 'Server error', 'Something went wrong. Please try again.');
});

/* =========================================================
   DATABASE SETUP AND START
========================================================= */

const PLAN_SEED = [
  {
    key: 'basic',
    name: 'Basic',
    price: 499,
    features: [
      'Ready-made turf website',
      'SquareTurf subdomain',
      '1 ground',
      'Up to 10 photos',
      'Manual bookings',
      'Basic dashboard',
      'Email support'
    ],
    limits: { grounds: 1, photos: 10, staff: 1 },
    active: true
  },
  {
    key: 'standard',
    name: 'Standard',
    price: 999,
    features: [
      'Everything in Basic',
      'Live slot availability',
      'Online booking',
      'Payment integration',
      'Offers',
      'Booking reports'
    ],
    limits: { grounds: 2, photos: 30, staff: 3 },
    active: true
  },
  {
    key: 'premium',
    name: 'Premium',
    price: 1999,
    features: [
      'Everything in Standard',
      'Multiple grounds',
      'Staff accounts',
      'Advanced analytics',
      'Priority support'
    ],
    limits: { grounds: 10, photos: 100, staff: 10 },
    active: true
  }
];

async function seedPlans() {
  for (const plan of PLAN_SEED) {
    await Plan.updateOne({ key: plan.key }, { $set: plan }, { upsert: true });
  }
}

async function createAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin@squareturf.com').toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'Admin@123';

  if (await User.exists({ email })) return;

  await User.create({
    name: 'SquareTurf Admin',
    email,
    passwordHash: await bcrypt.hash(password, 12),
    role: 'admin',
    tenant: null
  });

  console.log(`Admin created: ${email}`);
}

/* On your computer: node server.js starts the server. On Vercel the file is only imported (see api/index.js). */
if (require.main === module) {
  ensureReady()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`SquareTurf running on port ${PORT}`);
        console.log(`Base domain: ${BASE_DOMAIN}`);
      });
    })
    .catch((error) => {
      console.error('Failed to start server:', error.hint || error.message);
      process.exit(1);
    });
}

module.exports = app;