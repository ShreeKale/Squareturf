/*
 * App icon made from the logo the turf owner uploaded.
 * Used for the home-screen icon and for the splash screen Android shows while the installed app opens.
 *
 *   - With the "sharp" package the logo is placed on a white square at the size asked for (best result).
 *   - Without it the logo file is sent as it is.
 *   - With no logo, or if anything fails, this returns null and the normal generated icon is used.
 */
const fs = require('fs');
const path = require('path');

let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  console.warn('[pwa] "sharp" is not installed, so only PNG logos can be used as the app icon. Run: npm install sharp');
}

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BYTES = 5 * 1024 * 1024;
const CACHE_LIMIT = 60;
const cache = new Map(); // "turfId|logoUrl|size" -> { data, type }

const sniff = (buffer) => {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
};

/* The logo file: an uploaded file on disk (/uploads/...) or a full web address (Vercel Blob) */
async function readLogo(logoUrl) {
  if (/^https?:\/\//i.test(logoUrl)) {
    const response = await fetch(logoUrl, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error(`logo download failed (${response.status})`);

    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error('logo too large');
    return data;
  }

  const file = path.normalize(path.join(PUBLIC_DIR, logoUrl.split('?')[0]));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new Error('bad logo path');
  return fs.promises.readFile(file);
}

async function buildLogoIcon(tenant, size) {
  const logoUrl = String((tenant && tenant.logoUrl) || '').trim();
  if (!logoUrl) return null;

  const key = `${tenant._id}|${logoUrl}|${size}`;
  if (cache.has(key)) return cache.get(key);

  try {
    const original = await readLogo(logoUrl);
    let result;

    if (sharp) {
      const inner = Math.round(size * 0.78); // white margin so the logo is not cut by round or rounded icons
      const logo = await sharp(original).resize(inner, inner, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } }).png().toBuffer();
      const data = await sharp({ create: { width: size, height: size, channels: 4, background: '#ffffff' } })
        .composite([{ input: logo, gravity: 'centre' }])
        .png()
        .toBuffer();
      result = { data, type: 'image/png' };
    } else {
      /* Without sharp the file goes out unchanged, so it must really be a PNG (the manifest says image/png) */
      if (sniff(original) !== 'image/png') {
        console.warn(`[pwa] the logo of ${tenant.slug} is not a PNG and "sharp" is missing, so the default icon is used. Run: npm install sharp`);
        return null;
      }
      result = { data: original, type: 'image/png' };
    }

    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, result);
    return result;
  } catch (error) {
    console.error(`[pwa] logo icon failed for ${tenant.slug}: ${error.message}`);
    return null;
  }
}

module.exports = { buildLogoIcon };