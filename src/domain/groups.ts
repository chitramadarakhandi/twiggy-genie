/**
 * Group orders (bonus). The host opens a shared link for ONE restaurant; friends add dishes without an account.
 * Every item is checked against the friend's own diet/allergens AND the host's (the stricter of both), then the host
 * pulls the items into their cart and goes through the normal preview -> yes -> place_order flow. Friends cannot order.
 */
import { randomBytes } from "node:crypto";
import { db } from "../db.js";
import { User } from "./auth.js";
import { addToCart, viewCart } from "./cart.js";
import { distanceKm, getDish, getDishesFor, getRestaurant, publicDish } from "./catalog.js";
import { ToolError, notFound } from "./errors.js";
import { checkDish, normalizeAllergens, normalizeDiet, ProfileLike } from "./policy.js";
import { DIET_STRICTNESS } from "../agent/nlu.js";

const TTL = 24 * 3600_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join("");

export function createGroup(host: User, restaurantId: string) {
  const r = getRestaurant(String(restaurantId ?? "").toUpperCase());
  if (!r) throw notFound(`Restaurant ${restaurantId}`);
  if (!r.is_open) throw new ToolError("RESTAURANT_CLOSED", `${r.name} is closed right now.`);
  if (r.city !== host.city) throw new ToolError("OUT_OF_DELIVERY_AREA", `${r.name} does not deliver to ${host.city}.`);
  const code = newCode(), now = Date.now();
  db().prepare("INSERT INTO groups (code,host_id,restaurant_id,created_at,expires_at) VALUES (?,?,?,?,?)").run(code, host.id, r.id, now, now + TTL);
  return { code, restaurant: { id: r.id, name: r.name }, share_path: `/group.html?code=${code}`, expires_at: new Date(now + TTL).toISOString() };
}

function load(code: string) {
  const g = db().prepare("SELECT * FROM groups WHERE code=?").get(String(code ?? "").toUpperCase()) as any;
  if (!g || g.expires_at < Date.now()) throw notFound("Group order", "Ask the host for a fresh link.");
  return g;
}

/** Stricter-of-both profile for one friend. */
function combined(host: User, memberDiet?: unknown, memberAllergens?: unknown): ProfileLike {
  const md = normalizeDiet(memberDiet) ?? "nonveg";
  const diet = DIET_STRICTNESS[md] > DIET_STRICTNESS[host.diet] ? md : host.diet;
  const ma = normalizeAllergens(memberAllergens);
  return { diet, allergens: [...new Set([...host.allergens, ...ma.allergens])], custom_allergens: [...host.custom_allergens, ...ma.custom] };
}

function hostOf(g: any): User {
  const u = db().prepare("SELECT * FROM users WHERE id=?").get(g.host_id) as any;
  return { ...u, allergens: JSON.parse(u.allergens), custom_allergens: JSON.parse(u.custom_allergens), is_eval: !!u.is_eval };
}

export function groupMenu(code: string, diet?: unknown, allergens?: unknown) {
  const g = load(code), host = hostOf(g), r = getRestaurant(g.restaurant_id)!;
  const profile = combined(host, diet, allergens);
  const km = distanceKm(host, r);
  const all = getDishesFor(r.id);
  const safe = all.filter((d) => checkDish(profile, d).length === 0);
  return {
    code: g.code, closed: !!g.closed, host: host.name, restaurant: { id: r.id, name: r.name, cuisine: r.cuisine, is_open: !!r.is_open },
    dishes: safe.map((d) => publicDish(d, km)), hidden_for_you_count: all.length - safe.length,
    note: "Dishes are filtered by your diet/allergens and the host's.",
  };
}

export function addGroupItem(code: string, body: { name?: string; diet?: unknown; allergens?: unknown; dish_id?: string; quantity?: number }) {
  const g = load(code);
  if (g.closed) throw new ToolError("GROUP_CLOSED", "The host already closed this group order.");
  const member = String(body.name ?? "").replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 30);
  if (!member) throw new ToolError("INVALID_INPUT", "Enter your name.");
  const dish = getDish(String(body.dish_id ?? "").toUpperCase());
  if (!dish || dish.restaurant_id !== g.restaurant_id) throw notFound("Dish", "Pick a dish from this restaurant's menu.");
  const qty = Math.floor(Number(body.quantity ?? 1));
  if (!(qty >= 1 && qty <= 10)) throw new ToolError("INVALID_QUANTITY", "Quantity must be 1 to 10.");
  const v = checkDish(combined(hostOf(g), body.diet, body.allergens), dish);
  if (v.length) throw new ToolError(v[0]!.code, v[0]!.message, "Pick another dish.");
  const n = (db().prepare("SELECT COUNT(*) c FROM group_items WHERE code=?").get(g.code) as any).c;
  if (n >= 60) throw new ToolError("GROUP_FULL", "This group order is full.");
  db().prepare("INSERT INTO group_items (code,member,dish_id,quantity) VALUES (?,?,?,?)").run(g.code, member, dish.id, qty);
  return groupSummary(g.code);
}

export function groupSummary(code: string) {
  const g = load(code);
  const rows = db().prepare("SELECT id, member, dish_id, quantity FROM group_items WHERE code=? ORDER BY id").all(g.code) as any[];
  const items = rows.map((i) => { const d = getDish(i.dish_id)!; return { id: i.id, member: i.member, dish_id: d.id, name: d.name, quantity: i.quantity, line_total: d.price * i.quantity }; });
  return { code: g.code, closed: !!g.closed, restaurant: { id: g.restaurant_id, name: getRestaurant(g.restaurant_id)!.name }, items, total: items.reduce((s, i) => s + i.line_total, 0) };
}

/** Host only: move everyone's items into the host's cart. The host then previews and confirms as usual. */
export function checkoutGroup(host: User, code: string) {
  const g = load(code);
  if (g.host_id !== host.id) throw new ToolError("FORBIDDEN", "Only the host can check out this group order.", undefined, undefined, 403);
  const rows = db().prepare("SELECT dish_id, SUM(quantity) q FROM group_items WHERE code=? GROUP BY dish_id").all(g.code) as any[];
  if (!rows.length) throw new ToolError("GROUP_EMPTY", "Nobody has added anything yet.");
  const skipped: string[] = [];
  let first = true;
  for (const r of rows) {
    try { addToCart(host, { dish_id: r.dish_id, quantity: Math.min(50, r.q), mode: "set", replace_cart: first }); first = false; }
    catch (e: any) { skipped.push(`${getDish(r.dish_id)?.name}: ${e.message}`); }
  }
  db().prepare("UPDATE groups SET closed=1 WHERE code=?").run(g.code);
  return { cart: viewCart(host), skipped, next: "Open the chat and say 'show my cart', then confirm the preview with yes." };
}
