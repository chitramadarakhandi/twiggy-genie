import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { db } from "../db.js";
import { config } from "../config.js";
import { ToolError } from "./errors.js";
import { CITY_CENTERS, normalizeCity } from "./geo.js";
import { Diet, normalizeAllergens, normalizeDiet } from "./policy.js";

export interface User {
  id: string;
  email: string | null;
  name: string;
  diet: Diet;
  allergens: string[];
  custom_allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  is_eval: boolean;
}
export type TokenKind = "session" | "mcp" | "eval";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 86_400_000;

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString("hex")}$${h.toString("hex")}`;
}
function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const h = scryptSync(pw, Buffer.from(saltHex, "hex"), 64);
  const expected = Buffer.from(hashHex, "hex");
  return h.length === expected.length && timingSafeEqual(h, expected);
}

function rowToUser(r: any): User {
  return {
    id: r.id, email: r.email, name: r.name, diet: r.diet, allergens: JSON.parse(r.allergens), custom_allergens: JSON.parse(r.custom_allergens),
    city: r.city, address: r.address, lat: r.lat, lng: r.lng, budget: r.budget, is_eval: !!r.is_eval,
  };
}

export interface ProfileInput {
  name?: string;
  diet?: unknown;
  allergens?: unknown;
  city?: unknown;
  address?: unknown;
  lat?: unknown;
  lng?: unknown;
  budget?: unknown;
}

/** Validate + normalise profile input. Throws ToolError(400) on bad values. */
export function cleanProfile(input: ProfileInput, base?: Partial<User>) {
  const out: Pick<User, "diet" | "allergens" | "custom_allergens" | "city" | "address" | "lat" | "lng" | "budget"> = {
    diet: base?.diet ?? "veg",
    allergens: base?.allergens ?? [],
    custom_allergens: base?.custom_allergens ?? [],
    city: base?.city ?? "Bengaluru",
    address: base?.address ?? "",
    lat: base?.lat ?? 0,
    lng: base?.lng ?? 0,
    budget: base?.budget ?? 500,
  };
  if (input.diet !== undefined) {
    const d = normalizeDiet(input.diet);
    if (!d) throw new ToolError("INVALID_PROFILE", `Unknown diet "${String(input.diet)}".`, "Use one of: veg, jain, eggetarian, nonveg.");
    out.diet = d;
  }
  if (input.allergens !== undefined) {
    const n = normalizeAllergens(input.allergens);
    out.allergens = n.allergens;
    out.custom_allergens = n.custom;
  }
  let cityChanged = false;
  if (input.city !== undefined) {
    const c = normalizeCity(String(input.city));
    if (!c) throw new ToolError("INVALID_PROFILE", `We don't deliver in "${String(input.city)}" yet.`, "Supported cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.");
    cityChanged = c !== out.city;
    out.city = c;
  }
  if (input.budget !== undefined) {
    const b = Number(input.budget);
    if (!Number.isFinite(b) || b < 50 || b > 100_000) throw new ToolError("INVALID_PROFILE", "Budget must be between ₹50 and ₹100000.");
    out.budget = Math.round(b);
  }
  if (input.address !== undefined) out.address = String(input.address).trim().slice(0, 200);
  const center = CITY_CENTERS[out.city]!;
  if (input.lat !== undefined && input.lng !== undefined && input.lat !== null && input.lng !== null) {
    const la = Number(input.lat), lo = Number(input.lng);
    if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la - center.lat) > 0.5 || Math.abs(lo - center.lng) > 0.5) {
      throw new ToolError("INVALID_PROFILE", "Coordinates must be inside your city.");
    }
    out.lat = la; out.lng = lo;
  } else if (cityChanged || !out.lat || !out.lng) {
    out.lat = center.lat; out.lng = center.lng; // default: city centre
  }
  if (!out.address) out.address = `Home, ${out.city}`;
  return out;
}

function issueToken(userId: string, kind: TokenKind, ttlDays: number): string {
  const token = `tw_${kind}_${randomBytes(24).toString("hex")}`;
  const now = Date.now();
  db().prepare("INSERT INTO tokens (token_hash,user_id,kind,created_at,expires_at) VALUES (?,?,?,?,?)").run(sha256(token), userId, kind, now, now + ttlDays * DAY);
  return token;
}

function insertUser(p: { email: string | null; name: string; passwordHash: string | null; profile: ReturnType<typeof cleanProfile>; isEval: boolean }): User {
  const id = `U_${randomUUID().slice(0, 12)}`;
  db().prepare(
    "INSERT INTO users (id,email,name,password_hash,diet,allergens,custom_allergens,city,address,lat,lng,budget,is_eval,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(id, p.email, p.name, p.passwordHash, p.profile.diet, JSON.stringify(p.profile.allergens), JSON.stringify(p.profile.custom_allergens), p.profile.city, p.profile.address, p.profile.lat, p.profile.lng, p.profile.budget, p.isEval ? 1 : 0, Date.now());
  return getUser(id)!;
}

export function getUser(id: string): User | null {
  const r = db().prepare("SELECT * FROM users WHERE id=?").get(id);
  return r ? rowToUser(r) : null;
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

export function signup(body: { email?: string; password?: string; name?: string } & ProfileInput) {
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new ToolError("INVALID_INPUT", "Enter a valid email address.");
  const pw = String(body.password ?? "");
  if (pw.length < 8 || pw.length > 200) throw new ToolError("INVALID_INPUT", "Password must be at least 8 characters.");
  const name = String(body.name ?? "").trim().slice(0, 60) || email.split("@")[0]!;
  if (db().prepare("SELECT 1 FROM users WHERE email=?").get(email)) throw new ToolError("EMAIL_TAKEN", "An account with this email already exists.", "Log in instead.", undefined, 409);
  const profile = cleanProfile(body);
  const user = insertUser({ email, name, passwordHash: hashPassword(pw), profile, isEval: false });
  return { user, token: issueToken(user.id, "session", config.sessionTtlDays) };
}

// A dummy hash so login timing does not reveal whether an email exists.
const DUMMY = hashPassword("not-a-real-password");
export function login(emailIn: string, password: string) {
  const email = String(emailIn ?? "").trim().toLowerCase();
  const row = db().prepare("SELECT * FROM users WHERE email=?").get(email) as any;
  const ok = verifyPassword(String(password ?? ""), row?.password_hash ?? DUMMY);
  if (!row || !ok) throw new ToolError("INVALID_CREDENTIALS", "Wrong email or password.", undefined, undefined, 401);
  const user = rowToUser(row);
  return { user, token: issueToken(user.id, "session", config.sessionTtlDays) };
}

export function updateProfile(user: User, input: ProfileInput & { name?: string }) {
  const p = cleanProfile(input, user);
  const name = input.name !== undefined ? String(input.name).trim().slice(0, 60) || user.name : user.name;
  db().prepare("UPDATE users SET name=?,diet=?,allergens=?,custom_allergens=?,city=?,address=?,lat=?,lng=?,budget=? WHERE id=?")
    .run(name, p.diet, JSON.stringify(p.allergens), JSON.stringify(p.custom_allergens), p.city, p.address, p.lat, p.lng, p.budget, user.id);
  return getUser(user.id)!;
}

/** Contract endpoint: POST /api/eval/token. Creates a fresh isolated user from a profile. */
export function createEvalUser(profile: ProfileInput) {
  const p = cleanProfile(profile);
  const user = insertUser({ email: null, name: "Eval user", passwordHash: null, profile: p, isEval: true });
  return { user, token: issueToken(user.id, "eval", config.evalTokenTtlDays) };
}

/** Create a (replaceable) personal MCP token for connecting Claude Desktop / Cursor / Inspector. */
export function createMcpToken(user: User): string {
  db().prepare("DELETE FROM tokens WHERE user_id=? AND kind='mcp'").run(user.id);
  return issueToken(user.id, "mcp", config.mcpTokenTtlDays);
}

export function logout(token: string) {
  db().prepare("DELETE FROM tokens WHERE token_hash=?").run(sha256(token));
}

export function authenticate(token: string | undefined | null): { user: User; kind: TokenKind } | null {
  if (!token) return null;
  const r = db().prepare("SELECT user_id, kind, expires_at FROM tokens WHERE token_hash=?").get(sha256(token)) as any;
  if (!r || r.expires_at < Date.now()) return null;
  const user = getUser(r.user_id);
  return user ? { user, kind: r.kind } : null;
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1]!.trim() : null;
}

/** Seed two demo accounts so the live link can be tried without signing up. */
export function seedDemoUsers() {
  if (!config.seedDemoUsers) return;
  const demos = [
    { email: "demo@twiggy.dev", name: "Demo (veg, peanut allergy)", diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 400 },
    { email: "nonveg@twiggy.dev", name: "Demo (non-veg)", diet: "nonveg", allergens: [], city: "Mumbai", budget: 800 },
  ];
  for (const d of demos) {
    if (!db().prepare("SELECT 1 FROM users WHERE email=?").get(d.email)) {
      insertUser({ email: d.email, name: d.name, passwordHash: hashPassword("twiggy123"), profile: cleanProfile(d), isEval: false });
    }
  }
}
