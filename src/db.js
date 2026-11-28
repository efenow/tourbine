const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const dataDir = path.join(__dirname, '..', 'data');
const uploadsDir = process.env.UPLOADS_DIR || path.join(__dirname, '..', 'public', 'uploads');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const db = new Database(process.env.DB_PATH || path.join(dataDir, 'tourbine.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tours (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    description TEXT DEFAULT '',
    cover_image_path TEXT DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tour_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    image_path TEXT DEFAULT NULL,
    media_kind TEXT DEFAULT '360_image',
    media_path TEXT DEFAULT NULL,
    media_embed_url TEXT DEFAULT NULL,
    initial_pitch REAL DEFAULT 0,
    initial_yaw REAL DEFAULT 0,
    is_default INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tour_id) REFERENCES tours(id) ON DELETE CASCADE,
    UNIQUE (tour_id, slug)
  );

  CREATE TABLE IF NOT EXISTS hotspots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_room_id INTEGER NOT NULL,
    to_room_id INTEGER,
    pitch REAL DEFAULT 0,
    yaw REAL DEFAULT 0,
    text TEXT DEFAULT '',
    FOREIGN KEY (from_room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    FOREIGN KEY (to_room_id) REFERENCES rooms(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS info_points (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    pitch REAL DEFAULT NULL,
    yaw REAL DEFAULT NULL,
    x_percent REAL DEFAULT NULL,
    y_percent REAL DEFAULT NULL,
    title TEXT DEFAULT '',
    text TEXT DEFAULT '',
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    session_version INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS tour_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tour_id INTEGER NOT NULL,
    room_id INTEGER DEFAULT NULL,
    is_embed INTEGER DEFAULT 0,
    user_agent TEXT DEFAULT '',
    referer TEXT DEFAULT '',
    viewed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (tour_id) REFERENCES tours(id) ON DELETE CASCADE,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tour_views_tour_id ON tour_views(tour_id);
  CREATE INDEX IF NOT EXISTS idx_tour_views_viewed_at ON tour_views(viewed_at);
`);

// Safe migrations — each adds the column only when it is missing, so real
// failures (locked DB, disk full) surface instead of being swallowed.
function addColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumn('rooms', 'sort_order', 'INTEGER DEFAULT 0');
addColumn('tours', 'cover_image_path', 'TEXT DEFAULT NULL');
addColumn('rooms', 'media_kind', "TEXT DEFAULT '360_image'");
addColumn('rooms', 'media_path', 'TEXT DEFAULT NULL');
addColumn('rooms', 'media_embed_url', 'TEXT DEFAULT NULL');
addColumn('rooms', 'auto_rotate', 'INTEGER DEFAULT 0');
addColumn('rooms', 'auto_rotate_speed', 'REAL DEFAULT 1.0');
addColumn('hotspots', 'url', 'TEXT DEFAULT NULL');
addColumn('hotspots', 'is_external', 'INTEGER DEFAULT 0');
addColumn('rooms', 'default_hfov', 'REAL DEFAULT NULL');
addColumn('users', 'session_version', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tours', 'visibility', "TEXT NOT NULL DEFAULT 'public'");

// Make hotspots.to_room_id nullable so external (URL) hotspots can store NULL.
// Fresh installs get the nullable column via CREATE TABLE above; existing
// databases need a table rebuild because SQLite cannot ALTER COLUMN nullability.
const hotspotsInfo = db.prepare('PRAGMA table_info(hotspots)').all();
const toRoomIdCol = hotspotsInfo.find((c) => c.name === 'to_room_id');
if (toRoomIdCol && toRoomIdCol.notnull === 1) {
  try {
    // PRAGMA foreign_keys is a no-op inside a transaction, so set it OFF before
    // BEGIN and back ON after COMMIT/ROLLBACK.
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`
      BEGIN TRANSACTION;
      CREATE TABLE hotspots_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_room_id INTEGER NOT NULL,
        to_room_id INTEGER,
        pitch REAL DEFAULT 0,
        yaw REAL DEFAULT 0,
        text TEXT DEFAULT '',
        url TEXT DEFAULT NULL,
        is_external INTEGER DEFAULT 0,
        FOREIGN KEY (from_room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (to_room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );
      INSERT INTO hotspots_new SELECT id, from_room_id, to_room_id, pitch, yaw, text, url, is_external FROM hotspots;
      DROP TABLE hotspots;
      ALTER TABLE hotspots_new RENAME TO hotspots;
      COMMIT;
    `);
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

// Role migrations for legacy installs
db.exec(`
  UPDATE users SET role = 'user' WHERE role IN ('editor', 'viewer') OR role IS NULL;
`);

const systemAdmins = db.prepare("SELECT id FROM users WHERE role = 'system_admin' ORDER BY created_at ASC, id ASC").all();
if (systemAdmins.length === 0) {
  const oldestAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC, id ASC LIMIT 1").get();
  if (oldestAdmin) {
    db.prepare("UPDATE users SET role = 'system_admin' WHERE id = ?").run(oldestAdmin.id);
  }
} else if (systemAdmins.length > 1) {
  for (const extra of systemAdmins.slice(1)) {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(extra.id);
  }
}

// Backfill sort_order for existing rows that are still 0 (set to rowid so existing tours get stable order)
db.exec(`
  UPDATE rooms SET sort_order = id WHERE sort_order = 0
`);

db.exec(`
  UPDATE rooms
  SET media_path = image_path
  WHERE media_path IS NULL
    AND image_path IS NOT NULL
`);

// Create an initial system admin user from legacy password if no users exist yet
const userCount = db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
if (userCount === 0) {
  const legacy = db.prepare("SELECT value FROM settings WHERE key = 'password_hash'").get();
  if (legacy && legacy.value) {
    db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(
      'admin',
      legacy.value,
      'system_admin'
    );
  }
}

module.exports = db;
