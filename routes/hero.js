/*
 * Hero images: the photos in the slideshow at the top of the turf website.
 * Separate from the gallery photos in Website settings. Lives at /dashboard/hero.
 */
const express = require('express');
const multer = require('multer');

const Tenant = require('../models/Tenant');

const { requireAuth, requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');
const { saveImage, removeImage, EXTENSIONS: IMAGE_TYPES } = require('../utils/storage');

const router = express.Router();

const MAX_HERO = 6;                       // the slideshow shows up to six
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

router.use(requireAuth, requireOwner);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_HERO },
  fileFilter: (req, file, cb) =>
    IMAGE_TYPES[file.mimetype] ? cb(null, true) : cb(new Error('Only JPG, PNG or WebP images are allowed.'))
}).array('photos', MAX_HERO);

function handleUpload(req, res, next) {
  upload(req, res, (error) => {
    if (error) {
      req.uploadError =
        error.code === 'LIMIT_FILE_SIZE' ? 'Each image must be 4 MB or smaller.'
        : error.code === 'LIMIT_UNEXPECTED_FILE' || error.code === 'LIMIT_FILE_COUNT' ? `You can upload up to ${MAX_HERO} images at a time.`
        : error.message;
    }
    next();
  });
}

const render = (res, tenant, extra = {}) =>
  res.status(extra.status || 200).render('hero', {
    title: 'Hero images',
    tenant,
    heroImages: (tenant.heroImages || []).filter(Boolean),
    galleryCount: (tenant.images || []).filter(Boolean).length,
    max: MAX_HERO,
    error: extra.error || null
  });

router.get(
  '/',
  asyncHandler(async (req, res) => {
    await render(res, req.user.tenant);
  })
);

router.post(
  '/',
  handleUpload,
  asyncHandler(async (req, res) => {
    const tenant = await Tenant.findById(req.user.tenant._id);
    if (!tenant) return res.redirect('/dashboard');

    const fail = (error) => render(res, tenant, { status: 400, error });
    if (req.uploadError) return fail(req.uploadError);

    const current = (tenant.heroImages || []).filter(Boolean);
    const removed = new Set([].concat(req.body.remove || []).map(String).filter((url) => current.includes(url)));
    const kept = current.filter((url) => !removed.has(url));
    const files = req.files || [];

    if (kept.length + files.length > MAX_HERO) {
      return fail(`The slideshow holds up to ${MAX_HERO} images. Remove some first, or upload fewer.`);
    }

    const saved = [];
    try {
      for (const file of files) saved.push(await saveImage(tenant._id, file));

      tenant.heroImages = [...kept, ...saved];
      await tenant.save();

      /* Only after saving: delete the files that are no longer used */
      for (const url of removed) await removeImage(tenant._id, url);
    } catch (error) {
      console.error('Hero images failed:', error.message);
      for (const url of saved) await removeImage(tenant._id, url);
      return fail(
        /Image storage is not set up/.test(error.message)
          ? error.message
          : 'The images could not be saved. Please try again.'
      );
    }

    const changes = [];
    if (files.length) changes.push(`${files.length} added`);
    if (removed.size) changes.push(`${removed.size} removed`);
    req.session.flash = changes.length ? `Hero images updated (${changes.join(', ')}).` : 'No changes to save.';
    res.redirect('/dashboard/hero');
  })
);

module.exports = router;