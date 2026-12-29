const { createHash } = require('node:crypto');
const sharp = require('sharp');

const MAX_UPLOAD_BYTES = 1024 * 1024;
const IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp']);
const MEDIA_ID = /^[a-f0-9]{64}$/;

function imageError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

async function encodeImage(bytes, banner = false) {
  const image = sharp(bytes, { limitInputPixels: 40_000_000 });
  try {
    const { format, pages } = await image.metadata();
    if (!IMAGE_FORMATS.has(format) || pages > 1) {
      throw imageError('Upload a static JPEG, PNG, or WebP image.');
    }
    if (banner) {
      return await image.rotate()
        .resize({ width: 3840, height: 3840, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 94, smartSubsample: true, effort: 4 }).toBuffer();
    }
    const targetBytes = 120 * 1024;
    const maxSide = 1280;
    for (const [scale, quality] of [[1, 78], [1, 66], [0.8, 62], [0.6, 55], [0.4, 48], [0.25, 42]]) {
      const side = Math.round(maxSide * scale);
      const data = await image.clone().rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
        .webp({ quality, effort: 4 }).toBuffer();
      if (data.length <= targetBytes) return data;
    }
    throw imageError('Image could not be compressed to the storage limit.');
  } catch (error) {
    if (error.statusCode) throw error;
    throw imageError('Image is corrupt, too large to decode, or not a supported JPEG, PNG, or WebP.');
  }
}

function mediaId(data, scope) {
  return createHash('sha256').update(scope + ':').update(data).digest('hex');
}

function mediaUrl(id) {
  const origin = process.env.MEDIA_PUBLIC_ORIGIN || 'https://server2.globalcosmeticslines.com';
  return new URL('/api/media/' + id, origin).href;
}

async function brandingType(bytes) {
  // Inspect the actual file without decoding it into a new output format.
  if (bytes.length >= 22 && bytes.readUInt32LE(0) === 65536) {
    const count = bytes.readUInt16LE(4);
    const end = 6 + count * 16;
    if (count && end <= bytes.length) {
      for (let i = 6; i < end; i += 16) {
        const offset = bytes.readUInt32LE(i + 12);
        const size = bytes.readUInt32LE(i + 8);
        if (!size || offset < end || offset + size > bytes.length) throw imageError('Invalid ICO file.');
      }
      return 'image/x-icon';
    }
  }
  const metadata = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata().catch(() => null);
  if (!metadata || !['png', 'jpeg', 'webp', 'gif', 'avif'].includes(metadata.format)) {
    throw imageError('Choose a PNG, JPEG, WebP, GIF or ICO file.');
  }
  return 'image/' + metadata.format;
}

async function storeMedia(db, data, scope, contentType = 'image/webp') {
  const id = mediaId(data, scope);
  const images = db.collection('mediaImages');
  try {
    await images.updateOne({ _id: id }, {
      $setOnInsert: { data, scope, contentType, url: mediaUrl(id), bytes: data.length, createdAt: new Date() },
    }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  return id;
}

async function serveMedia(req, res, db) {
  const { id } = req.params;
  if (!MEDIA_ID.test(id)) return res.sendStatus(404);
  const image = await db.collection('mediaImages').findOne({ _id: id });
  if (!image) return res.sendStatus(404);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(image.contentType || 'image/webp').send(Buffer.from(image.data.value(true)));
}

module.exports = { brandingType, serveMedia, MAX_UPLOAD_BYTES, MEDIA_ID, encodeImage, imageError, mediaId, mediaUrl, storeMedia };
