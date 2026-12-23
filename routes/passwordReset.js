/*
 * Forgot password for turf owners.
 *   1  /forgot-password        owner types the email they signed up with
 *   2  we email a 6-digit code (valid 10 minutes, 5 tries, a new one can be sent after 60 seconds)
 *   3  /reset-password         owner types the code and a new password
 *   4  /login?reset=1          back to login
 *
 * The pages never say whether an email has an account, so nobody can use them to look up owners.
 * Only a hash of the code is stored. Admin accounts are not reset this way.
 */
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const User = require('../models/User');
const PasswordReset = require('../models/PasswordReset');
const mailer = require('../utils/mailer');
const { isValidEmail } = require('../utils/helpers');
const { createRateLimiter } = require('../utils/rateLimit');

const router = express.Router();

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_SECONDS = 60;
const MIN_PASSWORD = 8;

const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const hashCode = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');
const cleanEmail = (value) => String(value || '').trim().toLowerCase();

/* Sends a message when the mailer supports it. Returns true when it went out. */
async function send(to, subject, text) {
  if (typeof mailer.sendMail !== 'function') {
    console.error('[password reset] utils/mailer.js does not export sendMail, so no email was sent.');
    return false;
  }
  return mailer.sendMail({ to, subject, text });
}

/*
 * Makes a new code for this email and mails it.
 * Returns the seconds the owner still has to wait when a code was sent very recently
 * (and nothing is sent), otherwise 0. An unknown email also returns 0 and sends nothing.
 */
async function issueCode(email) {
  const user = await User.findOne({ email, role: 'owner' });
  if (!user) return 0;

  const existing = await PasswordReset.findOne({ user: user._id });
  if (existing && existing.sentAt) {
    const wait = Math.ceil((existing.sentAt.getTime() + RESEND_SECONDS * 1000 - Date.now()) / 1000);
    if (wait > 0) return wait;
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');

  await PasswordReset.findOneAndUpdate(
    { user: user._id },
    {
      codeHash: hashCode(code),
      expiresAt: new Date(Date.now() + CODE_MINUTES * 60 * 1000),
      sentAt: new Date(),
      attempts: 0
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  await send(
    user.email,
    'Your SquareTurf password reset code',
    `Hi ${user.name},\n\n` +
      `Your SquareTurf password reset code is ${code}.\n` +
      `It expires in ${CODE_MINUTES} minutes.\n\n` +
      `If you did not ask to reset your password, you can ignore this email. Your password has not been changed.`
  );

  return 0;
}

/* ---------- Step 1: ask for the code ---------- */

router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', { title: 'Forgot password', error: null, values: {} });
});

router.post(
  '/forgot-password',
  limiter,
  wrap(async (req, res) => {
    const email = cleanEmail(req.body.email);

    if (!isValidEmail(email)) {
      return res.status(400).render('forgot-password', {
        title: 'Forgot password',
        error: 'Please enter a valid email address.',
        values: { email }
      });
    }

    await issueCode(email);

    req.session.resetEmail = email;
    res.redirect('/reset-password');
  })
);

/* ---------- Step 2: type the code and a new password ---------- */

const showReset = (req, res, status, extra = {}) =>
  res.status(status).render('reset-password', {
    title: 'Reset password',
    email: req.session.resetEmail,
    error: null,
    notice: null,
    ...extra
  });

router.get('/reset-password', (req, res) => {
  if (!req.session.resetEmail) return res.redirect('/forgot-password');
  showReset(req, res, 200);
});

router.post(
  '/reset-password',
  limiter,
  wrap(async (req, res) => {
    const email = req.session.resetEmail;
    if (!email) return res.redirect('/forgot-password');

    const code = String(req.body.code || '').replace(/\s+/g, '');
    const password = String(req.body.password || '');
    const confirm = String(req.body.confirm || '');

    if (!/^\d{6}$/.test(code)) {
      return showReset(req, res, 400, { error: 'Enter the 6-digit code from the email.' });
    }
    if (password.length < MIN_PASSWORD) {
      return showReset(req, res, 400, { error: `Your new password must be at least ${MIN_PASSWORD} characters.` });
    }
    if (password !== confirm) {
      return showReset(req, res, 400, { error: 'The two passwords do not match.' });
    }

    const wrongCode = () =>
      showReset(req, res, 400, { error: 'That code is not correct or has expired. Check the email, or ask for a new code.' });

    const user = await User.findOne({ email, role: 'owner' });
    if (!user) return wrongCode();

    /* Every try counts, whether it is right or wrong. After MAX_ATTEMPTS the code is locked. */
    const record = await PasswordReset.findOneAndUpdate(
      { user: user._id, attempts: { $lt: MAX_ATTEMPTS } },
      { $inc: { attempts: 1 } },
      { new: true }
    );

    if (!record) {
      const exists = await PasswordReset.exists({ user: user._id });
      return exists
        ? showReset(req, res, 429, { error: 'Too many wrong tries. Ask for a new code below.' })
        : wrongCode();
    }

    if (record.expiresAt < new Date()) return wrongCode();

    const given = Buffer.from(hashCode(code));
    const wanted = Buffer.from(record.codeHash);
    const matches = given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
    if (!matches) return wrongCode();

    user.passwordHash = await bcrypt.hash(password, 12);
    await user.save();
    await PasswordReset.deleteOne({ user: user._id });

    delete req.session.resetEmail;

    send(
      user.email,
      'Your SquareTurf password was changed',
      `Hi ${user.name},\n\nYour SquareTurf password was just changed.\n\n` +
        `If this was not you, reset your password again right away from the login page.`
    ).catch(() => {});

    res.redirect('/login?reset=1');
  })
);

router.post(
  '/reset-password/resend',
  limiter,
  wrap(async (req, res) => {
    const email = req.session.resetEmail;
    if (!email) return res.redirect('/forgot-password');

    const wait = await issueCode(email);

    showReset(req, res, wait ? 429 : 200, wait
      ? { error: `Please wait ${wait} seconds before asking for another code.` }
      : { notice: 'We sent a new code. The old one no longer works.' });
  })
);

module.exports = router;