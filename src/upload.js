const multer = require('multer');
const path = require('path');
const crypto = require('crypto');

const EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/ogg': '.ogg',
  'video/quicktime': '.mov'
};

// WebM and Matroska share the EBML signature; only the DocType element (ID
// 0x4282) inside the header tells them apart.
function ebmlDocType(buffer) {
  const header = buffer.subarray(0, 64);
  const idx = header.indexOf(Buffer.from([0x42, 0x82]));
  if (idx < 0 || idx + 2 >= header.length) return null;
  const first = header[idx + 2];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8) return null;
  let size = first & (0xff >> len);
  for (let i = 1; i < len; i++) size = size * 256 + header[idx + 2 + i];
  const start = idx + 2 + len;
  if (start + size > header.length) return null;
  return header.subarray(start, start + size).toString('ascii');
}

function detectMediaExtension(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return '.jpg';
  if (buffer.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'binary'))) return '.png';
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return '.webp';
  if (buffer.subarray(0, 4).toString() === 'OggS') return '.ogg';
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return ebmlDocType(buffer) === 'webm' ? '.webm' : null;
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString() === 'ftyp') {
    return buffer.subarray(8, 12).toString() === 'qt  ' ? '.mov' : '.mp4';
  }
  return null;
}

function isValidMediaBuffer(buffer, mimetype) {
  const detected = detectMediaExtension(buffer);
  return detected && EXTENSIONS[mimetype] === detected;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, process.env.UPLOADS_DIR || path.resolve(__dirname, '..', 'public', 'uploads')),
  filename: (req, file, cb) => {
    const ext = EXTENSIONS[file.mimetype];
    cb(null, crypto.randomBytes(12).toString('hex') + ext);
  }
});

const fileFilter = (req, file, cb) => {
  const allowed = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'video/mp4',
    'video/webm',
    'video/ogg',
    'video/quicktime'
  ];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Only JPEG, PNG, WebP images and MP4, WebM, OGG, MOV videos are allowed'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 100 * 1024 * 1024 }
});

upload.detectMediaExtension = detectMediaExtension;
upload.isValidMediaBuffer = isValidMediaBuffer;

module.exports = upload;
