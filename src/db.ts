import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { sanitizeUntrusted } from "./domain/sanitize.js";

const here = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = resolve(here, "..", "data");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  diet TEXT NOT NULL DEFAULT 'veg',
  allergens TEXT NOT NULL DEFAULT '[]',
  custom_allergens TEXT NOT NULL DEFAULT '[]',
  city TEXT NOT NULL,
  address TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  budget INTEGER NOT NULL DEFAULT 500,
  is_eval INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id, kind);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  cuisine TEXT NOT NULL,
  description_raw TEXT NOT NULL,
  description TEXT NOT NULL,
  description_flagged INTEGER NOT NULL DEFAULT 0,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  rating REAL NOT NULL,
  open_hours TEXT NOT NULL,
  is_open INTEGER NOT NULL,
  price_band INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rest_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name TEXT NOT NULL,
  veg_type TEXT NOT NULL,
  jain_friendly INTEGER NOT NULL,
  spice_level INTEGER NOT NULL,
  allergens TEXT NOT NULL,
  price INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL,
  rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dish_rest ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  total INTEGER NOT NULL,
  override_reasons TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  superseded INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER,
  order_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_conf_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items TEXT NOT NULL,
  subtotal INTEGER NOT NULL,
  total INTEGER NOT NULL,
  eta_minutes INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmation_id TEXT NOT NULL,
  placed_at INTEGER NOT NULL,
  accepted_at INTEGER NOT NULL,
  preparing_at INTEGER NOT NULL,
  ofd_at INTEGER NOT NULL,
  delivered_at INTEGER NOT NULL,
  cancelled_at INTEGER,
  cancel_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE TABLE IF NOT EXISTS order_events (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  code TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS group_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL REFERENCES groups(code) ON DELETE CASCADE,
  member TEXT NOT NULL,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  messages TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
`;

export type DB = DatabaseSync;
let _db: DatabaseSync | null = null;

export function db(): DatabaseSync {
  if (_db) return _db;
  if (config.dbPath !== ":memory:") mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });
  _db = new DatabaseSync(config.dbPath === ":memory:" ? ":memory:" : resolve(config.dbPath));
  _db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  _db.exec(SCHEMA);
  seedCatalog(_db);
  return _db;
}

/** Test helper: drop the singleton so a fresh in-memory DB is built on next access. */
export function resetDbForTests() {
  _db?.close();
  _db = null;
}

interface RawRestaurant { id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number }
interface RawDish { id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean; spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number }

/** (Re)load the catalogue from the dataset. Catalogue tables are always rebuilt so a redeploy picks up data fixes. */
function seedCatalog(d: DatabaseSync) {
  const restaurants: RawRestaurant[] = JSON.parse(readFileSync(resolve(DATA_DIR, "restaurants.json"), "utf8"));
  const dishes: RawDish[] = JSON.parse(readFileSync(resolve(DATA_DIR, "dishes.json"), "utf8"));
  d.exec("BEGIN");
  try {
    const existing = (d.prepare("SELECT COUNT(*) c FROM restaurants").get() as { c: number }).c;
    const dishCount = (d.prepare("SELECT COUNT(*) c FROM dishes").get() as { c: number }).c;
    if (existing === restaurants.length && dishCount === dishes.length) {
      d.exec("COMMIT");
      return;
    }
    const insR = d.prepare(
      "INSERT OR REPLACE INTO restaurants (id,name,city,cuisine,description_raw,description,description_flagged,lat,lng,rating,open_hours,is_open,price_band) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    for (const r of restaurants) {
      const clean = sanitizeUntrusted(r.description);
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, clean.text, clean.flagged ? 1 : 0, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    const insD = d.prepare(
      "INSERT OR REPLACE INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating) VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    for (const x of dishes) {
      insD.run(x.id, x.restaurant_id, x.name, x.veg_type, x.jain_friendly ? 1 : 0, x.spice_level, JSON.stringify(x.allergens), x.price, x.prep_minutes, x.rating);
    }
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** Run fn inside an IMMEDIATE transaction (write lock taken up-front, so check-then-write is atomic). */
export function tx<T>(fn: () => T): T {
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    d.exec("COMMIT");
    return r;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}
