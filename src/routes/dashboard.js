const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const bcrypt = require('bcrypt');
const rateLimit = require('express-rate-limit');
const AdmZip = require('adm-zip');
const db = require('../db');
const upload = require('../upload');
const slugify = require('slugify');
const { isUserSetup, requireAuth, requireRole } = require('../auth');
const { validateCsrfToken } = require('../csrf');
const { normalizeVisibility } = require('../tour-data');

const BCRYPT_ROUNDS = 12;
const ROLE_SYSTEM_ADMIN = 'system_admin';
const ROLE_ADMIN = 'admin';
const ROLE_USER = 'user';
const MEDIA_360_IMAGE = '360_image';
const MEDIA_STILL_IMAGE = 'still_image';
const MEDIA_LOCAL_VIDEO = 'local_video';
const MEDIA_YOUTUBE_VIDEO = 'youtube_video';
const MEDIA_VIMEO_VIDEO = 'vimeo_video';
const MEDIA_EMBED = 'embed';
const MEDIA_KINDS = [MEDIA_360_IMAGE, MEDIA_STILL_IMAGE, MEDIA_LOCAL_VIDEO, MEDIA_YOUTUBE_VIDEO, MEDIA_VIMEO_VIDEO, MEDIA_EMBED];
const YOUTUBE_VIDEO_ID_LENGTH = 11;
const YOUTUBE_ID_PATTERN = new RegExp(`^[a-zA-Z0-9_-]{${YOUTUBE_VIDEO_ID_LENGTH}}$`);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
});

// General rate limiter applied to the entire dashboard to reduce abuse risk
const dashboardLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply dashboard limiter to all /dashboard routes
router.use(dashboardLimiter);

const uploadsDir = process.env.UPLOADS_DIR || path.resolve(path.join(__dirname, '..', '..', 'public', 'uploads'));
const tourImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 }
});

const MAX_IMPORT_ENTRIES = 500;
const MAX_IMPORT_RECORDS = 5000;
const MAX_IMPORT_BYTES = 250 * 1024 * 1024;
const MAX_EXPORT_BYTES = 250 * 1024 * 1024;

function rejectMultipartCsrf(req, res) {
  if (validateCsrfToken(req)) return false;
  if (req.file && req.file.filename) unlinkFile(`uploads/${req.file.filename}`);
  res.status(403).render('error', { title: 'Forbidden', status: 403, message: 'Invalid or missing CSRF token.' });
  return true;
}

function makeSlug(text) {
  return slugify(text, { lower: true, strict: true, trim: true });
}

function uniqueTourSlug(name, excludeId = null) {
  // Names with no Latin letters or digits slugify to '' and would be unreachable.
  let base = makeSlug(name) || 'tour';
  let slug = base;
  let i = 1;
  while (true) {
    const existing = db.prepare('SELECT id FROM tours WHERE slug = ?').get(slug);
    if (!existing || existing.id === excludeId) break;
    slug = `${base}-${i++}`;
  }
  return slug;
}

function uniqueRoomSlug(tourId, name, excludeId = null) {
  let base = makeSlug(name) || 'room';
  let slug = base;
  let i = 1;
  while (true) {
    const existing = db.prepare('SELECT id FROM rooms WHERE tour_id = ? AND slug = ?').get(tourId, slug);
    if (!existing || existing.id === excludeId) break;
    slug = `${base}-${i++}`;
  }
  return slug;
}

function unlinkFile(imagePath) {
  if (!imagePath) return;
  try {
    const filename = path.basename(imagePath);
    if (!filename || filename === '.' || filename === '..') return;
    const resolved = path.join(uploadsDir, filename);
    fs.unlinkSync(resolved);
  } catch (e) { /* file may not exist */ }
}

// Add a stored upload to an export ZIP straight from disk. Reads each file once
// and keeps raw bytes, so media is never base64-encoded in memory.
function addStoredFile(zip, storedPath, zipDir, name, state) {
  try {
    const filename = path.basename(String(storedPath || ''));
    // Nothing stored is not an error; only an over-limit export returns false
    if (!filename || filename === '.' || filename === '..') return true;
    const absolutePath = path.join(uploadsDir, filename);
    if (!fs.existsSync(absolutePath)) return true;
    const size = fs.statSync(absolutePath).size;
    if (state.bytes + size > MAX_EXPORT_BYTES) return false;
    const ext = path.extname(filename).toLowerCase();
    zip.addFile(`${zipDir}/${name}${ext}`, fs.readFileSync(absolutePath));
    state.bytes += size;
    return true;
  } catch (e) {
    // Skip media that cannot be read
    return true;
  }
}

// Match the name without its extension exactly, so `media/rooms/hall` never
// picks up `media/rooms/hall-2.jpg`.
function findMediaKey(mediaFiles, prefix) {
  for (const key of mediaFiles.keys()) {
    // Regex, not path.extname: extname('.png') is '' but an empty slug exports as `media/rooms/.png`.
    if (key.replace(/\.[^./]*$/, '') === prefix) return key;
  }
  return null;
}

function getSetting(key, defaultValue = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row || row.value == null) return defaultValue;
  return String(row.value);
}

function upsertSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value || '').trim());
}

function getCloudflaredConfig() {
  return {
    tunnelName: getSetting('cloudflared_tunnel_name', 'tourbine'),
    tunnelUuid: getSetting('cloudflared_tunnel_uuid', ''),
    credentialsFile: getSetting('cloudflared_credentials_file', ''),
    hostname: getSetting('cloudflared_hostname', ''),
    serviceUrl: getSetting('cloudflared_service_url', 'http://localhost:3000')
  };
}

function normalizeMediaKind(value, fallback = MEDIA_360_IMAGE) {
  const kind = String(value || '').trim();
  return MEDIA_KINDS.includes(kind) ? kind : fallback;
}

// parseFloat('0') is 0, which is a real value. Only fall back when the input
// is not a finite number.
function toNumber(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function isExternalVideoKind(kind) {
  return kind === MEDIA_YOUTUBE_VIDEO || kind === MEDIA_VIMEO_VIDEO;
}

function isImageKind(kind) {
  return kind === MEDIA_360_IMAGE || kind === MEDIA_STILL_IMAGE;
}

function isEmbedKind(kind) {
  return kind === MEDIA_EMBED;
}

function normalizeExternalVideoUrl(kind, input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (kind === MEDIA_YOUTUBE_VIDEO) {
      const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      let id = '';
      if (host === 'youtu.be') {
        id = parsed.pathname.replace(/\//g, '').trim();
      } else if (host === 'youtube.com' || host === 'm.youtube.com') {
        if (parsed.pathname === '/watch') id = parsed.searchParams.get('v') || '';
        else if (parsed.pathname.startsWith('/embed/')) id = parsed.pathname.split('/')[2] || '';
        else if (parsed.pathname.startsWith('/shorts/')) id = parsed.pathname.split('/')[2] || '';
      }
      id = String(id || '').trim();
      // YouTube video IDs are currently 11 characters.
      if (!YOUTUBE_ID_PATTERN.test(id)) return null;
      return `https://www.youtube.com/embed/${id}`;
    }
    if (kind === MEDIA_VIMEO_VIDEO) {
      const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      if (!(host === 'vimeo.com' || host.endsWith('.vimeo.com'))) return null;
      const match = parsed.pathname.match(/(\d+)/);
      if (!match) return null;
      return `https://player.vimeo.com/video/${match[1]}`;
    }
  } catch (e) {
    return null;
  }
  return null;
}

function normalizeEmbedUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function normalizeExternalUrl(input) {
  const raw = String(input || '').trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function getRoomFormContext(tour, room = null, error = null) {
  const currentRoom = room || null;
  const allRooms = currentRoom
    ? db.prepare('SELECT * FROM rooms WHERE tour_id = ? AND id != ? ORDER BY name ASC').all(tour.id, currentRoom.id)
    : [];
  const hotspots = currentRoom
    ? db.prepare(`
      SELECT h.*, r.name AS to_name
      FROM hotspots h
      LEFT JOIN rooms r ON r.id = h.to_room_id
      WHERE h.from_room_id = ?
    `).all(currentRoom.id)
    : [];
  const infoPoints = currentRoom
    ? db.prepare('SELECT * FROM info_points WHERE room_id = ? ORDER BY id ASC').all(currentRoom.id)
    : [];

  const media_kind = normalizeMediaKind(currentRoom && currentRoom.media_kind, MEDIA_360_IMAGE);
  const resolvedMediaPath = currentRoom ? (currentRoom.media_path || currentRoom.image_path || null) : null;

  return {
    title: currentRoom ? `Edit Room — ${currentRoom.name}` : 'New Room',
    tour,
    room: currentRoom ? { ...currentRoom, media_kind, media_path: resolvedMediaPath } : null,
    allRooms,
    hotspots,
    infoPoints,
    error: error || null
  };
}

// GET /dashboard/setup
router.get('/setup', (req, res) => {
  if (isUserSetup()) return res.redirect('/dashboard/login');
  res.render('dashboard/setup', { title: 'Create Admin Account', error: null });
});

// POST /dashboard/setup
router.post('/setup', (req, res) => {
  if (isUserSetup()) return res.redirect('/dashboard');
  const { username, password, confirm } = req.body;
  const cleanUsername = (username || '').trim();
  if (!cleanUsername || cleanUsername.length < 3) {
    return res.render('dashboard/setup', { title: 'Create Admin Account', error: 'Username must be at least 3 characters.' });
  }
  if (!password || password.length < 8) {
    return res.render('dashboard/setup', { title: 'Create Admin Account', error: 'Password must be at least 8 characters.' });
  }
  if (password !== confirm) {
    return res.render('dashboard/setup', { title: 'Create Admin Account', error: 'Passwords do not match.' });
  }
  const hash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  const result = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(
    cleanUsername,
    hash,
    ROLE_SYSTEM_ADMIN
  );
  req.session.userId = result.lastInsertRowid;
  req.session.sessionVersion = 0;
  req.session.save(() => res.redirect('/dashboard'));
});

// GET /dashboard/login
router.get('/login', (req, res) => {
  if (!isUserSetup()) return res.redirect('/dashboard/setup');
  if (req.session && req.session.userId) return res.redirect('/dashboard');
  res.render('dashboard/login', { title: 'Login', error: null });
});

// POST /dashboard/login
router.post('/login', loginLimiter, (req, res) => {
  if (!isUserSetup()) return res.redirect('/dashboard/setup');
  const { username, password } = req.body;
  const cleanUsername = (username || '').trim();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(cleanUsername);
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.render('dashboard/login', { title: 'Login', error: 'Incorrect username or password.' });
  }
  const returnTo = req.session.returnTo || '/dashboard';
  req.session.regenerate((err) => {
    if (err) return res.render('dashboard/login', { title: 'Login', error: 'Session error. Please try again.' });
    req.session.userId = user.id;
    req.session.sessionVersion = user.session_version;
    req.session.save(() => res.redirect(returnTo));
  });
});

// POST /dashboard/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/dashboard/login'));
});

// All routes below require authentication
router.use(requireAuth);

const requireAdmin = requireRole([ROLE_SYSTEM_ADMIN, ROLE_ADMIN]);

const VALID_ROLES = [ROLE_SYSTEM_ADMIN, ROLE_ADMIN, ROLE_USER];

function canGrantAdmin(user) {
  return user && user.role === ROLE_SYSTEM_ADMIN;
}

function renderUsersPage(res, error = null, formData = {}) {
  const users = db.prepare('SELECT id, username, role, created_at FROM users ORDER BY created_at ASC').all();
  res.render('dashboard/users', { title: 'Users', users, error, formData });
}

// GET /dashboard
router.get('/', (req, res) => {
  const tours = db.prepare(`
    SELECT t.*, COUNT(r.id) AS room_count
    FROM tours t
    LEFT JOIN rooms r ON r.tour_id = t.id
    GROUP BY t.id
    ORDER BY t.created_at DESC
  `).all();
  const totalRooms = db.prepare('SELECT COUNT(*) AS cnt FROM rooms').get().cnt;
  const totalViews = db.prepare('SELECT COUNT(*) AS cnt FROM tour_views').get().cnt;
  const totalUsers = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  res.render('dashboard/index', { title: 'Dashboard', tours, totalRooms, totalViews, totalUsers });
});

// GET /dashboard/analytics
router.get('/analytics', (req, res) => {
  const totalViews = db.prepare('SELECT COUNT(*) AS cnt FROM tour_views').get().cnt;
  const views7d = db.prepare("SELECT COUNT(*) AS cnt FROM tour_views WHERE viewed_at >= datetime('now', '-7 days')").get().cnt;
  const views24h = db.prepare("SELECT COUNT(*) AS cnt FROM tour_views WHERE viewed_at >= datetime('now', '-1 day')").get().cnt;
  const tours = db.prepare(`
    SELECT t.*,
      COUNT(v.id) AS views_total,
      SUM(CASE WHEN v.viewed_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS views_7d,
      SUM(CASE WHEN v.viewed_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS views_24h
    FROM tours t
    LEFT JOIN tour_views v ON v.tour_id = t.id
    GROUP BY t.id
    ORDER BY views_total DESC, t.created_at DESC
  `).all();
  res.render('dashboard/analytics', {
    title: 'Analytics',
    totalViews,
    views7d,
    views24h,
    tours
  });
});

// GET /dashboard/cloudflared
router.get('/cloudflared', requireAdmin, (req, res) => {
  res.render('dashboard/cloudflared', {
    title: 'Cloudflared',
    config: getCloudflaredConfig(),
    error: null,
    saved: false
  });
});

// POST /dashboard/cloudflared
router.post('/cloudflared', requireAdmin, (req, res) => {
  const tunnelName = String(req.body.tunnel_name || '').trim() || 'tourbine';
  const tunnelUuid = String(req.body.tunnel_uuid || '').trim();
  const credentialsFile = String(req.body.credentials_file || '').trim();
  const hostname = String(req.body.hostname || '').trim();
  const serviceUrl = String(req.body.service_url || '').trim() || 'http://localhost:3000';

  if (tunnelName.length > 120 || tunnelUuid.length > 200 || credentialsFile.length > 400 || hostname.length > 255 || serviceUrl.length > 255) {
    return res.render('dashboard/cloudflared', {
      title: 'Cloudflared',
      config: { tunnelName, tunnelUuid, credentialsFile, hostname, serviceUrl },
      error: 'One or more fields are too long.',
      saved: false
    });
  }

  upsertSetting('cloudflared_tunnel_name', tunnelName);
  upsertSetting('cloudflared_tunnel_uuid', tunnelUuid);
  upsertSetting('cloudflared_credentials_file', credentialsFile);
  upsertSetting('cloudflared_hostname', hostname);
  upsertSetting('cloudflared_service_url', serviceUrl);

  res.render('dashboard/cloudflared', {
    title: 'Cloudflared',
    config: { tunnelName, tunnelUuid, credentialsFile, hostname, serviceUrl },
    error: null,
    saved: true
  });
});

// GET /dashboard/users
router.get('/users', requireAdmin, (req, res) => {
  renderUsersPage(res);
});

// POST /dashboard/users
router.post('/users', requireAdmin, (req, res) => {
  const { username, password, confirm, role } = req.body;
  const cleanUsername = (username || '').trim();
  const selectedRole = role || ROLE_USER;

  if (!cleanUsername || cleanUsername.length < 3) {
    return renderUsersPage(res, 'Username must be at least 3 characters.', { username: cleanUsername, role: selectedRole });
  }
  if (!VALID_ROLES.includes(selectedRole) || selectedRole === ROLE_SYSTEM_ADMIN) {
    return renderUsersPage(res, 'Invalid role selected.', { username: cleanUsername, role: selectedRole });
  }
  if (selectedRole === ROLE_ADMIN && !canGrantAdmin(req.user)) {
    return renderUsersPage(res, 'Only the system admin can assign the admin role.', { username: cleanUsername, role: ROLE_USER });
  }
  if (!password || password.length < 8) {
    return renderUsersPage(res, 'Password must be at least 8 characters.', { username: cleanUsername, role: selectedRole });
  }
  if (password !== confirm) {
    return renderUsersPage(res, 'Passwords do not match.', { username: cleanUsername, role: selectedRole });
  }

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUsername);
  if (existing) {
    return renderUsersPage(res, 'Username is already in use.', { username: cleanUsername, role: selectedRole });
  }

  const hash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(cleanUsername, hash, selectedRole);
  res.redirect('/dashboard/users');
});

// POST /dashboard/users/:id/role
router.post('/users/:id/role', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'User not found' });
  const newRole = req.body.role;
  if (!VALID_ROLES.includes(newRole) || newRole === ROLE_SYSTEM_ADMIN) {
    return renderUsersPage(res, 'Invalid role selected.');
  }
  if (user.role === ROLE_SYSTEM_ADMIN) {
    return renderUsersPage(res, 'The system admin role cannot be changed.');
  }
  if (newRole === ROLE_ADMIN && !canGrantAdmin(req.user)) {
    return renderUsersPage(res, 'Only the system admin can promote users to admin.');
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(newRole, user.id);
  res.redirect('/dashboard/users');
});

// POST /dashboard/users/:id/password
router.post('/users/:id/password', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'User not found' });
  // An admin may reset their own password or a regular user's. Resetting another
  // admin or the system admin is reserved for the system admin.
  const isSelf = req.user && req.user.id === user.id;
  if (user.role !== ROLE_USER && !isSelf && !canGrantAdmin(req.user)) {
    return renderUsersPage(res, 'Only the system admin can reset an admin password.');
  }
  const { password, confirm } = req.body;
  if (!password || password.length < 8) {
    return renderUsersPage(res, 'Password must be at least 8 characters.');
  }
  if (password !== confirm) {
    return renderUsersPage(res, 'Passwords do not match.');
  }
  const hash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  db.prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?').run(hash, user.id);
  res.redirect('/dashboard/users');
});

// DELETE /dashboard/users/:id
router.delete('/users/:id', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'User not found' });
  if (req.user && req.user.id === user.id) {
    return renderUsersPage(res, 'You cannot delete your own account while logged in.');
  }
  // Only the system admin may delete another admin account.
  if (user.role !== ROLE_USER && !canGrantAdmin(req.user)) {
    return renderUsersPage(res, 'Only the system admin can delete an admin account.');
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  res.redirect('/dashboard/users');
});

// GET /dashboard/tours/new
router.get('/tours/new', requireAdmin, (req, res) => {
  res.render('dashboard/tour-form', { title: 'New Tour', tour: null, error: null });
});

// GET /dashboard/tours/import
router.get('/tours/import', requireAdmin, (req, res) => {
  res.render('dashboard/tour-import', { title: 'Import Tour', error: null });
});

// POST /dashboard/tours
router.post('/tours', requireAdmin, (req, res) => {
  upload.single('cover_image')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Cover image is too large. Maximum size is 100 MB.'
        : 'File upload failed.';
      return res.render('dashboard/tour-form', { title: 'New Tour', tour: null, error: msg });
    }
    if (rejectMultipartCsrf(req, res)) return;
    if (req.file && !upload.isValidMediaBuffer(fs.readFileSync(req.file.path), req.file.mimetype)) {
      unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/tour-form', { title: 'New Tour', tour: null, error: 'Invalid media file.' });
    }

    const { name, description } = req.body;
    if (!name || !name.trim()) {
      if (req.file) unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/tour-form', { title: 'New Tour', tour: null, error: 'Name is required' });
    }
    const slug = uniqueTourSlug(name.trim());
    const cover_image_path = req.file ? 'uploads/' + req.file.filename : null;
    db.prepare('INSERT INTO tours (name, slug, description, cover_image_path, visibility) VALUES (?, ?, ?, ?, ?)').run(
      name.trim(),
      slug,
      description || '',
      cover_image_path,
      normalizeVisibility(req.body.visibility)
    );
    res.redirect('/dashboard');
  });
});

// POST /dashboard/tours/import
router.post('/tours/import', requireAdmin, (req, res) => {
  tourImportUpload.single('tour_file')(req, res, (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'Import file is too large. Maximum size is 150 MB.'
        : 'Import failed.';
      return res.render('dashboard/tour-import', { title: 'Import Tour', error: message });
    }
    if (!req.file || !req.file.buffer) {
      return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'Please select an export file (ZIP or JSON).' });
    }
    if (rejectMultipartCsrf(req, res)) return;

    let payload;
    const createdFiles = [];

    try {
      const fileName = req.file.originalname || '';
      const isZip = fileName.toLowerCase().endsWith('.zip');
      
      if (isZip) {
        // Parse ZIP file
         const zip = new AdmZip(req.file.buffer);
         const jsonEntry = zip.getEntry('tour.json');
         if (!jsonEntry) {
           return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'ZIP file is missing tour.json.' });
         }
         if (Number(jsonEntry.header && jsonEntry.header.size) > MAX_IMPORT_BYTES) {
           throw new Error('Import metadata is too large.');
         }
         const jsonContent = jsonEntry.getData().toString('utf8');
        payload = JSON.parse(jsonContent);

        // Keep entry handles instead of base64 copies so each media file is
        // only decoded when it is actually written.
         const entries = zip.getEntries();
         if (entries.length > MAX_IMPORT_ENTRIES) throw new Error('Import contains too many archive entries.');
         const mediaFiles = new Map();
          let expandedBytes = 0;
          entries.forEach(entry => {
           const size = Number(entry.header && entry.header.size) || 0;
           expandedBytes += size;
           if (expandedBytes > MAX_IMPORT_BYTES) throw new Error('Import content is too large.');
           if (entry.entryName.startsWith('media/') && !entry.isDirectory) {
            mediaFiles.set(entry.entryName, entry);
          }
        });

        // Store media files map for later use
        payload._mediaFiles = mediaFiles;
      } else {
        // Legacy JSON format
        payload = JSON.parse(req.file.buffer.toString('utf8'));
        payload._mediaFiles = new Map();
      }
    } catch (parseError) {
      return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'Invalid export file.' });
    }

    // Support both v1 (JSON) and v2 (ZIP) formats
    const supportedFormats = ['tourbine-tour-export-v1', 'tourbine-tour-export-v2'];
    if (!payload || !supportedFormats.includes(payload.format) || !payload.tour || !Array.isArray(payload.rooms)) {
      return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'Unsupported export format.' });
    }

    const sourceTour = payload.tour;
     const sourceRooms = payload.rooms;
    const sourceHotspots = Array.isArray(payload.hotspots) ? payload.hotspots : [];
     const sourceInfoPoints = Array.isArray(payload.info_points) ? payload.info_points : [];
     if (sourceRooms.length + sourceHotspots.length + sourceInfoPoints.length > MAX_IMPORT_RECORDS) {
       return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'Import contains too many records.' });
     }
     const mediaFiles = payload._mediaFiles || new Map();
     let importedBytes = 0;
    const tourName = String(sourceTour.name || '').trim();
    if (!tourName) {
      return res.render('dashboard/tour-import', { title: 'Import Tour', error: 'Export is missing a tour name.' });
    }

     function writeMediaAsset(asset, fallbackName) {
      if (!asset || typeof asset !== 'object') return null;
       const base64 = asset.data_base64;
       const buffer = asset.buffer || (base64 ? Buffer.from(base64, 'base64') : null);
       if (!buffer || !buffer.length || buffer.length > MAX_IMPORT_BYTES || importedBytes + buffer.length > MAX_IMPORT_BYTES) return null;
       importedBytes += buffer.length;
       const ext = upload.detectMediaExtension(buffer);
       if (!ext) return null;

      const filename = `${crypto.randomBytes(12).toString('hex')}${ext}`;
      const absolutePath = path.join(uploadsDir, filename);
      fs.writeFileSync(absolutePath, buffer);
       return `uploads/${filename}`;
     }

     function readArchiveAsset(entry) {
       const size = Number(entry && entry.header && entry.header.size);
       if (!Number.isFinite(size) || size > MAX_IMPORT_BYTES || importedBytes + size > MAX_IMPORT_BYTES) return null;
       const buffer = entry.getData();
       return buffer.length === size ? buffer : null;
     }

    // Wrap every insert in one transaction so a failed import rolls back
    // instead of leaving a half-written tour behind.
    const importTour = db.transaction(() => {
      const newTourSlug = uniqueTourSlug(tourName);
      let coverImagePath = null;
      
      // Try cover from mediaFiles (ZIP) first, then from asset (JSON)
      const coverMediaKey = findMediaKey(mediaFiles, 'media/cover');
      if (coverMediaKey) {
         coverImagePath = writeMediaAsset({ buffer: readArchiveAsset(mediaFiles.get(coverMediaKey)), filename: coverMediaKey }, 'cover');
      } else if (sourceTour.cover_image_asset) {
        coverImagePath = writeMediaAsset(sourceTour.cover_image_asset, 'cover');
      }
      if (coverImagePath) createdFiles.push(coverImagePath);

      const result = db.prepare('INSERT INTO tours (name, slug, description, cover_image_path, visibility) VALUES (?, ?, ?, ?, ?)').run(
        tourName,
        newTourSlug,
        String(sourceTour.description || ''),
        coverImagePath,
        normalizeVisibility(sourceTour.visibility)
      );
      const newTourId = result.lastInsertRowid;
      const roomIdBySourceSlug = new Map();

      for (let i = 0; i < sourceRooms.length; i += 1) {
        const sourceRoom = sourceRooms[i] || {};
        const roomName = String(sourceRoom.name || '').trim() || `Room ${i + 1}`;
        const mediaKind = normalizeMediaKind(sourceRoom.media_kind, MEDIA_360_IMAGE);
        const roomSlug = uniqueRoomSlug(newTourId, roomName);
        const parsedSortOrder = Number(sourceRoom.sort_order);
        let mediaPath = null;
        let mediaEmbedUrl = null;

        if (isExternalVideoKind(mediaKind)) {
          mediaEmbedUrl = normalizeExternalVideoUrl(mediaKind, sourceRoom.media_embed_url) || null;
        } else if (isEmbedKind(mediaKind)) {
           mediaEmbedUrl = normalizeEmbedUrl(sourceRoom.media_embed_url);
        } else {
          // Local media - try ZIP first, then JSON asset
          const mediaKey = `media/rooms/${sourceRoom.slug}`;
          const mediaKeyWithExt = findMediaKey(mediaFiles, mediaKey);
          if (mediaKeyWithExt) {
             mediaPath = writeMediaAsset({ buffer: readArchiveAsset(mediaFiles.get(mediaKeyWithExt)), filename: mediaKeyWithExt }, sourceRoom.slug);
          } else if (sourceRoom.media_asset) {
            mediaPath = writeMediaAsset(sourceRoom.media_asset, sourceRoom.slug);
          }
          if (mediaPath) createdFiles.push(mediaPath);
        }

        const imagePath = isImageKind(mediaKind) ? mediaPath : null;

        const roomInsert = db.prepare(`
          INSERT INTO rooms (tour_id, name, slug, image_path, media_kind, media_path, media_embed_url, initial_pitch, initial_yaw, is_default, sort_order, auto_rotate, auto_rotate_speed)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          newTourId,
          roomName,
          roomSlug,
          imagePath,
          mediaKind,
          mediaPath,
          mediaEmbedUrl,
          parseFloat(sourceRoom.initial_pitch) || 0,
          parseFloat(sourceRoom.initial_yaw) || 0,
          sourceRoom.is_default ? 1 : 0,
          Number.isFinite(parsedSortOrder) ? parsedSortOrder : (i + 1),
          sourceRoom.auto_rotate ? 1 : 0,
          toNumber(sourceRoom.auto_rotate_speed, 1.0)
        );

        roomIdBySourceSlug.set(sourceRoom.slug == null ? roomSlug : String(sourceRoom.slug), roomInsert.lastInsertRowid);
      }

      for (const hs of sourceHotspots) {
        const fromId = roomIdBySourceSlug.get(String(hs.from_room_slug || ''));
        const toId = roomIdBySourceSlug.get(String(hs.to_room_slug || ''));
        if (!fromId) continue;
        if (hs.is_external && normalizeExternalUrl(hs.url)) {
          // External link hotspot
          db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            fromId,
            null,
            parseFloat(hs.pitch) || 0,
            parseFloat(hs.yaw) || 0,
            String(hs.text || ''),
            normalizeExternalUrl(hs.url),
            1
          );
        } else if (toId && fromId !== toId) {
          // Room-to-room hotspot
          db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            fromId,
            toId,
            parseFloat(hs.pitch) || 0,
            parseFloat(hs.yaw) || 0,
            String(hs.text || ''),
            null,
            0
          );
        }
      }

      for (const ip of sourceInfoPoints) {
        const roomId = roomIdBySourceSlug.get(String(ip.room_slug || ''));
        if (!roomId) continue;
        const title = String(ip.title || '').trim();
        const text = String(ip.text || '').trim();
        if (!title && !text) continue;
        db.prepare(`
          INSERT INTO info_points (room_id, pitch, yaw, x_percent, y_percent, title, text)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          roomId,
          ip.pitch === '' || ip.pitch == null ? null : parseFloat(ip.pitch),
          ip.yaw === '' || ip.yaw == null ? null : parseFloat(ip.yaw),
          ip.x_percent === '' || ip.x_percent == null ? null : parseFloat(ip.x_percent),
          ip.y_percent === '' || ip.y_percent == null ? null : parseFloat(ip.y_percent),
          title,
          text
        );
      }

      const defaultCount = db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE tour_id = ? AND is_default = 1').get(newTourId).cnt;
      if (defaultCount === 0) {
        const firstRoom = db.prepare('SELECT id FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1').get(newTourId);
        if (firstRoom) db.prepare('UPDATE rooms SET is_default = 1 WHERE id = ?').run(firstRoom.id);
      }

      return newTourId;
    });

    try {
      const newTourId = importTour();
      return res.redirect(`/dashboard/tours/${newTourId}/rooms`);
    } catch (importError) {
      for (const filePath of createdFiles) unlinkFile(filePath);
      return res.render('dashboard/tour-import', {
        title: 'Import Tour',
        error: 'Import failed.'
      });
    }
  });
});

// GET /dashboard/tours/:id/edit
router.get('/tours/:id/edit', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.id);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  res.render('dashboard/tour-form', { title: 'Edit Tour', tour, error: null });
});

// PUT /dashboard/tours/:id
router.put('/tours/:id', requireAdmin, (req, res) => {
  upload.single('cover_image')(req, res, (err) => {
    const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.id);
    if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Cover image is too large. Maximum size is 100 MB.'
        : 'File upload failed.';
      return res.render('dashboard/tour-form', { title: 'Edit Tour', tour, error: msg });
    }
    if (rejectMultipartCsrf(req, res)) return;
    if (req.file && !upload.isValidMediaBuffer(fs.readFileSync(req.file.path), req.file.mimetype)) {
      unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/tour-form', { title: 'Edit Tour', tour, error: 'Invalid media file.' });
    }

    const { name, description, remove_cover } = req.body;
    if (!name || !name.trim()) {
      if (req.file) unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/tour-form', { title: 'Edit Tour', tour, error: 'Name is required' });
    }
    const slug = uniqueTourSlug(name.trim(), tour.id);
    let cover_image_path = tour.cover_image_path;
    if (remove_cover === 'on' && cover_image_path) {
      unlinkFile(cover_image_path);
      cover_image_path = null;
    }
    if (req.file) {
      if (cover_image_path) unlinkFile(cover_image_path);
      cover_image_path = 'uploads/' + req.file.filename;
    }
    db.prepare('UPDATE tours SET name = ?, slug = ?, description = ?, cover_image_path = ?, visibility = ? WHERE id = ?').run(
      name.trim(),
      slug,
      description || '',
      cover_image_path,
      normalizeVisibility(req.body.visibility),
      tour.id
    );
    res.redirect('/dashboard');
  });
});

// POST /dashboard/tours/:id/duplicate
router.post('/tours/:id/duplicate', requireAdmin, (req, res) => {
  const original = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.id);
  if (!original) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });

  const newSlug = uniqueTourSlug('Copy of ' + original.name);
  const insertTour = db.prepare('INSERT INTO tours (name, slug, description, cover_image_path, visibility) VALUES (?, ?, ?, NULL, ?)');
  const newTourId = insertTour.run('Copy of ' + original.name, newSlug, original.description || '', normalizeVisibility(original.visibility)).lastInsertRowid;

  // Duplicate rooms (without image files — images must be re-uploaded)
  const rooms = db.prepare('SELECT * FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC').all(original.id);
  const roomIdMap = {}; // original room id → new room id

  for (const room of rooms) {
    const newRoomSlug = uniqueRoomSlug(newTourId, room.name);
    const mediaKind = normalizeMediaKind(room.media_kind, MEDIA_360_IMAGE);
    let mediaEmbedUrl = null;
    if (isExternalVideoKind(mediaKind)) {
      mediaEmbedUrl = normalizeExternalVideoUrl(mediaKind, room.media_embed_url);
    } else if (isEmbedKind(mediaKind)) {
      mediaEmbedUrl = normalizeEmbedUrl(room.media_embed_url);
    }
    const result = db.prepare(
      `
      INSERT INTO rooms (
        tour_id, name, slug, image_path, media_kind, media_path, media_embed_url,
        initial_pitch, initial_yaw, is_default, sort_order, auto_rotate, auto_rotate_speed
      )
      VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `
    ).run(
      newTourId,
      room.name,
      newRoomSlug,
      mediaKind,
      mediaEmbedUrl,
      room.initial_pitch,
      room.initial_yaw,
      room.is_default,
      room.sort_order,
      room.auto_rotate ? 1 : 0,
      room.auto_rotate_speed || 1.0
    );
    roomIdMap[room.id] = result.lastInsertRowid;
  }

  // Duplicate hotspots (only those where both from and to rooms are in the duplicated set)
  const hotspots = db.prepare('SELECT * FROM hotspots WHERE from_room_id IN (SELECT id FROM rooms WHERE tour_id = ?)').all(original.id);
   for (const hs of hotspots) {
    const newFromId = roomIdMap[hs.from_room_id];
    const newToId = roomIdMap[hs.to_room_id];
    if (hs.is_external && normalizeExternalUrl(hs.url)) {
      // External link hotspot
      if (newFromId) {
        db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          newFromId, null, hs.pitch, hs.yaw, hs.text, normalizeExternalUrl(hs.url), 1
        );
      }
    } else if (newFromId && newToId) {
      // Room-to-room hotspot
      db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        newFromId, newToId, hs.pitch, hs.yaw, hs.text, null, 0
      );
    }
  }

  // Duplicate info points for duplicated rooms
  const infoPoints = db.prepare('SELECT * FROM info_points WHERE room_id IN (SELECT id FROM rooms WHERE tour_id = ?)').all(original.id);
  for (const ip of infoPoints) {
    const newRoomId = roomIdMap[ip.room_id];
    if (newRoomId) {
      db.prepare(`
        INSERT INTO info_points (room_id, pitch, yaw, x_percent, y_percent, title, text)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(newRoomId, ip.pitch, ip.yaw, ip.x_percent, ip.y_percent, ip.title, ip.text);
    }
  }

  res.redirect(`/dashboard/tours/${newTourId}/rooms`);
});

// GET /dashboard/tours/:id/export
router.get('/tours/:id/export', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.id);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });

  const rooms = db.prepare('SELECT * FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC').all(tour.id);
  const hotspots = db.prepare(`
    SELECT h.*, fr.slug AS from_slug, tr.slug AS to_slug
    FROM hotspots h
    JOIN rooms fr ON fr.id = h.from_room_id
    LEFT JOIN rooms tr ON tr.id = h.to_room_id
    WHERE fr.tour_id = ?
  `).all(tour.id);
  const infoPoints = db.prepare(`
    SELECT ip.*, r.slug AS room_slug
    FROM info_points ip
    JOIN rooms r ON r.id = ip.room_id
    WHERE r.tour_id = ?
    ORDER BY ip.id ASC
  `).all(tour.id);

  const payload = {
    format: 'tourbine-tour-export-v2',
    exported_at: new Date().toISOString(),
    tour: {
      name: tour.name,
      description: tour.description || '',
      slug: tour.slug,
      visibility: normalizeVisibility(tour.visibility)
    },
    rooms: rooms.map((room) => ({
      name: room.name,
      slug: room.slug,
      media_kind: normalizeMediaKind(room.media_kind, MEDIA_360_IMAGE),
      media_embed_url: room.media_embed_url || null,
      initial_pitch: room.initial_pitch,
      initial_yaw: room.initial_yaw,
      auto_rotate: !!room.auto_rotate,
      auto_rotate_speed: room.auto_rotate_speed || 1.0,
      is_default: !!room.is_default,
      sort_order: room.sort_order
    })),
    hotspots: hotspots.map((hs) => ({
      from_room_slug: hs.from_slug,
      to_room_slug: hs.to_slug,
      pitch: hs.pitch,
      yaw: hs.yaw,
      text: hs.text || '',
      url: normalizeExternalUrl(hs.url),
      is_external: !!hs.is_external
    })),
    info_points: infoPoints.map((ip) => ({
      room_slug: ip.room_slug,
      pitch: ip.pitch,
      yaw: ip.yaw,
      x_percent: ip.x_percent,
      y_percent: ip.y_percent,
      title: ip.title || '',
      text: ip.text || ''
    }))
  };

  // Create zip file
  const zip = new AdmZip();
  const jsonBuffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  if (jsonBuffer.length > MAX_EXPORT_BYTES) {
    return res.status(413).render('error', { title: 'Export too large', status: 413, message: 'Tour export exceeds the size limit.' });
  }
  zip.addFile('tour.json', jsonBuffer);

  // Media goes into the ZIP from disk, so it is never base64-encoded in memory
  const exportState = { bytes: jsonBuffer.length };
  if (!addStoredFile(zip, tour.cover_image_path, 'media', 'cover', exportState)) {
    return res.status(413).render('error', { title: 'Export too large', status: 413, message: 'Tour export exceeds the size limit.' });
  }

  for (const room of rooms) {
    const mediaPath = room.media_path || room.image_path;
    const kind = normalizeMediaKind(room.media_kind, MEDIA_360_IMAGE);
    if (mediaPath && (isImageKind(kind) || kind === MEDIA_LOCAL_VIDEO)) {
      if (!addStoredFile(zip, mediaPath, 'media/rooms', room.slug, exportState)) {
        return res.status(413).render('error', { title: 'Export too large', status: 413, message: 'Tour export exceeds the size limit.' });
      }
    }
  }

  const zipBuffer = zip.toBuffer();
  const safeSlug = makeSlug(tour.slug || tour.name || 'tour');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeSlug || 'tour'}.tourbine.zip"`);
  return res.send(zipBuffer);
});

// DELETE /dashboard/tours/:id
router.delete('/tours/:id', requireAdmin, (req, res) => {
  const rooms = db.prepare('SELECT * FROM rooms WHERE tour_id = ?').all(req.params.id);
  for (const room of rooms) unlinkFile(room.media_path || room.image_path);
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.id);
  if (tour && tour.cover_image_path) unlinkFile(tour.cover_image_path);
  db.prepare('DELETE FROM tours WHERE id = ?').run(req.params.id);
  res.redirect('/dashboard');
});

// GET /dashboard/tours/:tourId/rooms
router.get('/tours/:tourId/rooms', (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const rooms = db.prepare('SELECT * FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC').all(tour.id);
  res.render('dashboard/rooms', { title: `Rooms — ${tour.name}`, tour, rooms });
});

// GET /dashboard/tours/:tourId/rooms/new
router.get('/tours/:tourId/rooms/new', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  res.render('dashboard/room-form', getRoomFormContext(tour));
});

// POST /dashboard/tours/:tourId/rooms
router.post('/tours/:tourId/rooms', requireAdmin, (req, res, next) => {
  upload.single('media_file')(req, res, (err) => {
    const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
    if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });

    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Image is too large. Maximum size is 100 MB.'
        : 'File upload failed.';
      return res.render('dashboard/room-form', getRoomFormContext(tour, null, msg));
    }
    if (rejectMultipartCsrf(req, res)) return;
    if (req.file && !upload.isValidMediaBuffer(fs.readFileSync(req.file.path), req.file.mimetype)) {
      unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/room-form', getRoomFormContext(tour, null, 'Invalid media file.'));
    }

    const { name, initial_pitch, initial_yaw, is_default, media_kind, external_video_url, embed_url, auto_rotate, auto_rotate_speed, default_hfov } = req.body;
    if (!name || !name.trim()) {
      if (req.file) unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/room-form', getRoomFormContext(tour, null, 'Room name is required'));
    }

    const mediaKind = normalizeMediaKind(media_kind);
    let mediaPath = req.file ? 'uploads/' + req.file.filename : null;
    let mediaEmbedUrl = null;
    let imagePath = null;

    if (isExternalVideoKind(mediaKind)) {
      if (req.file) unlinkFile(mediaPath);
      mediaPath = null;
      mediaEmbedUrl = normalizeExternalVideoUrl(mediaKind, external_video_url);
      if (!mediaEmbedUrl) {
        return res.render('dashboard/room-form', getRoomFormContext(tour, null, 'Please provide a valid YouTube or Vimeo URL.'));
      }
    } else if (isEmbedKind(mediaKind)) {
      if (req.file) unlinkFile(mediaPath);
      mediaPath = null;
      mediaEmbedUrl = normalizeEmbedUrl(embed_url);
      if (!mediaEmbedUrl) {
        return res.render('dashboard/room-form', getRoomFormContext(tour, null, 'Please provide a valid http/https embed URL.'));
      }
    } else {
      mediaEmbedUrl = null;
      imagePath = isImageKind(mediaKind) ? mediaPath : null;
    }

    const slug = uniqueRoomSlug(tour.id, name.trim());

    const existingRooms = db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE tour_id = ?').get(tour.id).cnt;
    const setDefault = is_default === 'on' || existingRooms === 0;

    if (setDefault) {
      db.prepare('UPDATE rooms SET is_default = 0 WHERE tour_id = ?').run(tour.id);
    }

    const maxOrder = db.prepare('SELECT MAX(sort_order) AS m FROM rooms WHERE tour_id = ?').get(tour.id).m || 0;

    db.prepare(`
      INSERT INTO rooms (tour_id, name, slug, image_path, media_kind, media_path, media_embed_url, initial_pitch, initial_yaw, is_default, sort_order, auto_rotate, auto_rotate_speed, default_hfov)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tour.id, name.trim(), slug, imagePath, mediaKind, mediaPath, mediaEmbedUrl,
      parseFloat(initial_pitch) || 0,
      parseFloat(initial_yaw) || 0,
      setDefault ? 1 : 0,
      maxOrder + 1,
      auto_rotate === 'on' ? 1 : 0,
      toNumber(auto_rotate_speed, 1.0),
      toNumber(default_hfov, null)
    );

    res.redirect(`/dashboard/tours/${tour.id}/rooms`);
  });
});

// GET /dashboard/tours/:tourId/rooms/:roomId/edit
router.get('/tours/:tourId/rooms/:roomId/edit', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });
  res.render('dashboard/room-form', getRoomFormContext(tour, room));
});

// PUT /dashboard/tours/:tourId/rooms/:roomId
router.put('/tours/:tourId/rooms/:roomId', requireAdmin, (req, res, next) => {
  upload.single('media_file')(req, res, (err) => {
    const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
    if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
    const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
    if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Image is too large. Maximum size is 100 MB.'
        : 'File upload failed.';
      return res.render('dashboard/room-form', getRoomFormContext(tour, room, msg));
    }
    if (rejectMultipartCsrf(req, res)) return;
    if (req.file && !upload.isValidMediaBuffer(fs.readFileSync(req.file.path), req.file.mimetype)) {
      unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/room-form', getRoomFormContext(tour, room, 'Invalid media file.'));
    }

    const { name, initial_pitch, initial_yaw, is_default, media_kind, external_video_url, embed_url, auto_rotate, auto_rotate_speed, default_hfov } = req.body;
    if (!name || !name.trim()) {
      if (req.file) unlinkFile('uploads/' + req.file.filename);
      return res.render('dashboard/room-form', getRoomFormContext(tour, room, 'Room name is required'));
    }

    const slug = uniqueRoomSlug(tour.id, name.trim(), room.id);
    const currentMediaKind = normalizeMediaKind(room.media_kind, MEDIA_360_IMAGE);
    const mediaKind = normalizeMediaKind(media_kind, currentMediaKind);
    const oldMediaPath = room.media_path || room.image_path || null;
    let mediaPath = oldMediaPath;
    let mediaEmbedUrl = null;

    // Validate before touching files, so a rejected edit never deletes the
    // room's current media.
    if (isExternalVideoKind(mediaKind) || isEmbedKind(mediaKind)) {
      mediaEmbedUrl = isEmbedKind(mediaKind)
        ? normalizeEmbedUrl(embed_url)
        : normalizeExternalVideoUrl(mediaKind, external_video_url);
      if (req.file) unlinkFile('uploads/' + req.file.filename);
      if (!mediaEmbedUrl) {
        const msg = isEmbedKind(mediaKind) ? 'Please provide a valid http/https embed URL.' : 'Please provide a valid YouTube or Vimeo URL.';
        return res.render('dashboard/room-form', getRoomFormContext(tour, room, msg));
      }
      mediaPath = null;
    } else if (req.file) {
      mediaPath = 'uploads/' + req.file.filename;
    }

    const imagePath = isImageKind(mediaKind) ? mediaPath : null;

    const setDefault = is_default === 'on';
    if (setDefault) {
      db.prepare('UPDATE rooms SET is_default = 0 WHERE tour_id = ?').run(tour.id);
    }

    db.prepare(`
      UPDATE rooms
      SET name = ?, slug = ?, image_path = ?, media_kind = ?, media_path = ?, media_embed_url = ?, initial_pitch = ?, initial_yaw = ?, is_default = ?, auto_rotate = ?, auto_rotate_speed = ?, default_hfov = ?
      WHERE id = ?
    `).run(
      name.trim(), slug, imagePath, mediaKind, mediaPath, mediaEmbedUrl,
      parseFloat(initial_pitch) || 0,
      parseFloat(initial_yaw) || 0,
      setDefault ? 1 : (room.is_default || 0),
      auto_rotate === 'on' ? 1 : 0,
      toNumber(auto_rotate_speed, 1.0),
      toNumber(default_hfov, null),
      room.id
    );
    if (oldMediaPath && oldMediaPath !== mediaPath) unlinkFile(oldMediaPath);

    res.redirect(`/dashboard/tours/${tour.id}/rooms/${room.id}/edit`);
  });
});

// DELETE /dashboard/tours/:tourId/rooms/:roomId
router.delete('/tours/:tourId/rooms/:roomId', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  unlinkFile(room.media_path || room.image_path);
  db.prepare('DELETE FROM rooms WHERE id = ?').run(room.id);

  if (room.is_default) {
    const next = db.prepare('SELECT id FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1').get(tour.id);
    if (next) db.prepare('UPDATE rooms SET is_default = 1 WHERE id = ?').run(next.id);
  }

  res.redirect(`/dashboard/tours/${tour.id}/rooms`);
});

// POST /dashboard/tours/:tourId/rooms/:roomId/set-default
router.post('/tours/:tourId/rooms/:roomId/set-default', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  db.prepare('UPDATE rooms SET is_default = 0 WHERE tour_id = ?').run(tour.id);
  db.prepare('UPDATE rooms SET is_default = 1 WHERE id = ?').run(room.id);

  res.redirect(`/dashboard/tours/${tour.id}/rooms`);
});

// POST /dashboard/tours/:tourId/rooms/:roomId/hotspots
router.post('/tours/:tourId/rooms/:roomId/hotspots', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  const { hotspot_type, to_room_id, external_url, pitch, yaw, text } = req.body;

   if (hotspot_type === 'external') {
     const safeExternalUrl = normalizeExternalUrl(external_url);
     if (!safeExternalUrl) {
      return res.status(400).render('error', { title: 'Error', status: 400, message: 'External URL is required' });
    }
    db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
       room.id, null, parseFloat(pitch) || 0, parseFloat(yaw) || 0, text || '', safeExternalUrl, 1
    );
  } else {
    const toRoom = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(to_room_id, tour.id);
    if (!toRoom) return res.status(400).render('error', { title: 'Error', status: 400, message: 'Invalid target room' });
    if (toRoom.id === room.id) return res.status(400).render('error', { title: 'Error', status: 400, message: 'A hotspot cannot link a room to itself' });

    db.prepare('INSERT INTO hotspots (from_room_id, to_room_id, pitch, yaw, text, url, is_external) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      room.id, toRoom.id, parseFloat(pitch) || 0, parseFloat(yaw) || 0, text || '', null, 0
    );
  }

  res.redirect(`/dashboard/tours/${tour.id}/rooms/${room.id}/edit`);
});

// POST /dashboard/tours/:tourId/rooms/:roomId/info-points
router.post('/tours/:tourId/rooms/:roomId/info-points', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  const { pitch, yaw, x_percent, y_percent, title, text } = req.body;
  const infoTitle = String(title || '').trim();
  const infoText = String(text || '').trim();
  if (!infoTitle && !infoText) {
    return res.status(400).render('error', { title: 'Error', status: 400, message: 'Info point title or text is required' });
  }

  db.prepare(`
    INSERT INTO info_points (room_id, pitch, yaw, x_percent, y_percent, title, text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    room.id,
    pitch === '' || pitch == null ? null : parseFloat(pitch),
    yaw === '' || yaw == null ? null : parseFloat(yaw),
    x_percent === '' || x_percent == null ? null : parseFloat(x_percent),
    y_percent === '' || y_percent == null ? null : parseFloat(y_percent),
    infoTitle,
    infoText
  );

  res.redirect(`/dashboard/tours/${tour.id}/rooms/${room.id}/edit`);
});

// Renumber the whole tour while swapping, so rooms that share a sort_order
// (imports, legacy rows) still move.
const moveRoom = db.transaction((tourId, roomId, delta) => {
  const rooms = db.prepare('SELECT id FROM rooms WHERE tour_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC').all(tourId);
  const idx = rooms.findIndex(r => r.id === roomId);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= rooms.length) return;
  [rooms[idx], rooms[target]] = [rooms[target], rooms[idx]];
  const update = db.prepare('UPDATE rooms SET sort_order = ? WHERE id = ?');
  rooms.forEach((r, i) => update.run(i + 1, r.id));
});

// POST /dashboard/tours/:tourId/rooms/:roomId/move-up
router.post('/tours/:tourId/rooms/:roomId/move-up', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  moveRoom(tour.id, room.id, -1);
  res.redirect(`/dashboard/tours/${tour.id}/rooms`);
});

// POST /dashboard/tours/:tourId/rooms/:roomId/move-down
router.post('/tours/:tourId/rooms/:roomId/move-down', requireAdmin, (req, res) => {
  const tour = db.prepare('SELECT * FROM tours WHERE id = ?').get(req.params.tourId);
  if (!tour) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Tour not found' });
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? AND tour_id = ?').get(req.params.roomId, tour.id);
  if (!room) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Room not found' });

  moveRoom(tour.id, room.id, 1);
  res.redirect(`/dashboard/tours/${tour.id}/rooms`);
});

// PUT /dashboard/hotspots/:id
router.put('/hotspots/:id', requireAdmin, (req, res) => {
  const hotspot = db.prepare(`
    SELECT h.*, r.tour_id, r.id AS room_id
    FROM hotspots h
    JOIN rooms r ON r.id = h.from_room_id
    WHERE h.id = ?
  `).get(req.params.id);

  if (!hotspot) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Hotspot not found' });

  const { hotspot_type, to_room_id, external_url, pitch, yaw, text } = req.body;

   if (hotspot_type === 'external') {
     const safeExternalUrl = normalizeExternalUrl(external_url);
     if (!safeExternalUrl) {
      return res.status(400).render('error', { title: 'Error', status: 400, message: 'External URL is required' });
    }
    db.prepare('UPDATE hotspots SET to_room_id = NULL, pitch = ?, yaw = ?, text = ?, url = ?, is_external = 1 WHERE id = ?').run(
      parseFloat(pitch) || 0,
      parseFloat(yaw) || 0,
      text || '',
       safeExternalUrl,
      hotspot.id
    );
  } else {
    const toRoom = db.prepare('SELECT id FROM rooms WHERE id = ? AND tour_id = ?').get(to_room_id, hotspot.tour_id);
    if (!toRoom || toRoom.id === hotspot.room_id) {
      return res.status(400).render('error', { title: 'Error', status: 400, message: 'Invalid target room' });
    }
    db.prepare('UPDATE hotspots SET to_room_id = ?, pitch = ?, yaw = ?, text = ?, url = NULL, is_external = 0 WHERE id = ?').run(
      toRoom.id,
      parseFloat(pitch) || 0,
      parseFloat(yaw) || 0,
      text || '',
      hotspot.id
    );
  }

  res.redirect(`/dashboard/tours/${hotspot.tour_id}/rooms/${hotspot.room_id}/edit`);
});

// DELETE /dashboard/hotspots/:id
router.delete('/hotspots/:id', requireAdmin, (req, res) => {
  const hotspot = db.prepare(`
    SELECT h.*, r.tour_id, r.id AS room_id
    FROM hotspots h
    JOIN rooms r ON r.id = h.from_room_id
    WHERE h.id = ?
  `).get(req.params.id);

  if (!hotspot) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Hotspot not found' });

  db.prepare('DELETE FROM hotspots WHERE id = ?').run(hotspot.id);
  res.redirect(`/dashboard/tours/${hotspot.tour_id}/rooms/${hotspot.room_id}/edit`);
});

// PUT /dashboard/info-points/:id
router.put('/info-points/:id', requireAdmin, (req, res) => {
  const infoPoint = db.prepare(`
    SELECT ip.*, r.tour_id, r.id AS room_id
    FROM info_points ip
    JOIN rooms r ON r.id = ip.room_id
    WHERE ip.id = ?
  `).get(req.params.id);

  if (!infoPoint) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Info point not found' });

  const { pitch, yaw, x_percent, y_percent, title, text } = req.body;
  const infoTitle = String(title || '').trim();
  const infoText = String(text || '').trim();
  if (!infoTitle && !infoText) {
    return res.status(400).render('error', { title: 'Error', status: 400, message: 'Info point title or text is required' });
  }

  db.prepare(`
    UPDATE info_points
    SET pitch = ?, yaw = ?, x_percent = ?, y_percent = ?, title = ?, text = ?
    WHERE id = ?
  `).run(
    pitch === '' || pitch == null ? null : parseFloat(pitch),
    yaw === '' || yaw == null ? null : parseFloat(yaw),
    x_percent === '' || x_percent == null ? null : parseFloat(x_percent),
    y_percent === '' || y_percent == null ? null : parseFloat(y_percent),
    infoTitle,
    infoText,
    infoPoint.id
  );

  res.redirect(`/dashboard/tours/${infoPoint.tour_id}/rooms/${infoPoint.room_id}/edit`);
});

// DELETE /dashboard/info-points/:id
router.delete('/info-points/:id', requireAdmin, (req, res) => {
  const infoPoint = db.prepare(`
    SELECT ip.*, r.tour_id, r.id AS room_id
    FROM info_points ip
    JOIN rooms r ON r.id = ip.room_id
    WHERE ip.id = ?
  `).get(req.params.id);

  if (!infoPoint) return res.status(404).render('error', { title: 'Not Found', status: 404, message: 'Info point not found' });

  db.prepare('DELETE FROM info_points WHERE id = ?').run(infoPoint.id);
  res.redirect(`/dashboard/tours/${infoPoint.tour_id}/rooms/${infoPoint.room_id}/edit`);
});

module.exports = router;
