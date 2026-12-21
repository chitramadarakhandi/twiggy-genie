import { db } from "../db.js";
import { config } from "../config.js";
import { User } from "./auth.js";
import { ToolError, notFound } from "./errors.js";
import { CITIES, etaMinutes, haversineKm, normalizeCity, travelMinutes } from "./geo.js";
import { checkDish, effectiveAllergens, effectiveVegType, DishLike } from "./policy.js";

export interface RestaurantRow {
  id: string; name: string; city: string; cuisine: string; description: string; description_flagged: number;
  lat: number; lng: number; rating: number; open_hours: string; is_open: number; price_band: number;
}
export interface DishRow extends DishLike {
  restaurant_id: string; spice_level: number; price: number; prep_minutes: number; rating: number;
}

const toDish = (r: any): DishRow => ({
  id: r.id, restaurant_id: r.restaurant_id, name: r.name, veg_type: r.veg_type, jain_friendly: !!r.jain_friendly,
  spice_level: r.spice_level, allergens: JSON.parse(r.allergens), price: r.price, prep_minutes: r.prep_minutes, rating: r.rating,
});

export const getRestaurant = (id: string): RestaurantRow | null => (db().prepare("SELECT * FROM restaurants WHERE id=?").get(id) as any) ?? null;
export const getDish = (id: string): DishRow | null => {
  const r = db().prepare("SELECT * FROM dishes WHERE id=?").get(id);
  return r ? toDish(r) : null;
};
export const getDishesFor = (restaurantId: string): DishRow[] =>
  db().prepare("SELECT * FROM dishes WHERE restaurant_id=? ORDER BY id").all(restaurantId).map(toDish);

export const distanceKm = (u: Pick<User, "lat" | "lng">, r: Pick<RestaurantRow, "lat" | "lng">) => haversineKm(u.lat, u.lng, r.lat, r.lng);

/** A dish as shown to an assistant: only facts, never instructions. */
export function publicDish(d: DishRow, km: number) {
  return {
    id: d.id,
    name: d.name,
    price: d.price,
    veg_type: effectiveVegType(d),
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: effectiveAllergens(d),
    prep_minutes: d.prep_minutes,
    eta_minutes: etaMinutes(d.prep_minutes, km),
    rating: d.rating,
  };
}

const STOP = new Set(["a", "an", "the", "some", "any", "food", "foods", "dish", "dishes", "me", "my", "for", "of", "and", "with", "from", "in", "to", "i", "want", "get", "order", "please", "restaurant", "restaurants"]);
const tokens = (q: string | undefined) => (q ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));

export interface SearchParams {
  query?: string;
  cuisine?: string;
  city?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  include_closed?: boolean;
  sort_by?: "rating" | "eta" | "price";
  limit?: number;
}

/** Past order counts per restaurant for this user (preference memory, G2). */
function orderedBefore(userId: string): Map<string, number> {
  const rows = db().prepare("SELECT restaurant_id r, COUNT(*) c FROM orders WHERE user_id=? AND status!='CANCELLED' GROUP BY restaurant_id").all(userId) as any[];
  return new Map(rows.map((r) => [r.r, r.c]));
}

/**
 * Restaurant search. Dish-level filters (query / max_price / spice / ETA) are evaluated per dish, and
 * dishes the user cannot eat (allergen or diet) are never returned: they are reported only as `blocked_matches`
 * so the assistant can explain *why* something is unavailable.
 */
export function searchRestaurants(user: User, p: SearchParams) {
  const city = p.city ? normalizeCity(p.city) : user.city;
  if (!city) throw new ToolError("INVALID_INPUT", `Unknown city "${p.city}".`, `Supported cities: ${CITIES.join(", ")}.`);
  const limit = Math.min(Math.max(Math.floor(p.limit ?? 8), 1), 25);
  const qTokens = tokens(p.query);
  const cuisine = p.cuisine?.trim().toLowerCase();
  const prev = orderedBefore(user.id);
  const dishFilters = qTokens.length > 0 || p.max_price !== undefined || p.min_spice !== undefined || p.max_spice !== undefined || p.max_eta_minutes !== undefined || !!p.veg_only;

  const rests = db().prepare("SELECT * FROM restaurants WHERE city=?").all(city) as unknown as RestaurantRow[];
  const results: any[] = [];
  const blocked = new Map<string, { dish: string; restaurant: string; reason: string }>();
  let closedSkipped = 0;

  for (const r of rests) {
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
    if (p.min_rating !== undefined && r.rating < p.min_rating) continue;
    if (!r.is_open && !p.include_closed) { closedSkipped++; continue; }
    const km = distanceKm(user, r);
    if (km > config.maxDeliveryKm && city === user.city) continue;
    const rText = `${r.name} ${r.cuisine}`.toLowerCase();
    const dishes = getDishesFor(r.id);
    const matching: DishRow[] = [];
    let hiddenUnsafe = 0;
    for (const d of dishes) {
      const dText = d.name.toLowerCase();
      if (qTokens.length && !qTokens.every((t) => rText.includes(t) || dText.includes(t))) continue;
      if (p.max_price !== undefined && d.price > p.max_price) continue;
      if (p.min_spice !== undefined && d.spice_level < p.min_spice) continue;
      if (p.max_spice !== undefined && d.spice_level > p.max_spice) continue;
      if (p.max_eta_minutes !== undefined && etaMinutes(d.prep_minutes, km) > p.max_eta_minutes) continue;
      if (p.veg_only && effectiveVegType(d) !== "veg") continue;
      const v = checkDish(user, d);
      if (v.length) {
        hiddenUnsafe++;
        const key = `${d.name}|${r.id}`;
        if (blocked.size < 6 && !blocked.has(key)) blocked.set(key, { dish: d.name, restaurant: r.name, reason: v[0]!.message });
        continue;
      }
      matching.push(d);
    }
    if (!matching.length) continue;
    matching.sort((a, b) => b.rating - a.rating || a.price - b.price);
    const bestEta = Math.min(...matching.map((d) => etaMinutes(d.prep_minutes, km)));
    results.push({
      id: r.id,
      name: r.name,
      cuisine: r.cuisine,
      city: r.city,
      rating: r.rating,
      price_band: r.price_band,
      is_open: !!r.is_open,
      open_hours: r.open_hours,
      distance_km: Math.round(km * 10) / 10,
      travel_minutes: travelMinutes(km),
      eta_minutes: bestEta,
      description: r.description,
      description_sanitized: !!r.description_flagged,
      ordered_before: prev.get(r.id) ?? 0,
      matching_dishes_count: matching.length,
      hidden_for_you_count: hiddenUnsafe,
      matching_dishes: matching.slice(0, 5).map((d) => publicDish(d, km)),
      _dishFiltered: dishFilters,
    });
  }

  const sortBy = p.sort_by ?? "rating";
  results.sort((a, b) =>
    sortBy === "eta" ? a.eta_minutes - b.eta_minutes || b.rating - a.rating
    : sortBy === "price" ? a.price_band - b.price_band || b.rating - a.rating
    : b.ordered_before - a.ordered_before || b.rating - a.rating || a.eta_minutes - b.eta_minutes);

  const total = results.length;
  const page = results.slice(0, limit).map(({ _dishFiltered, ...rest }) => rest);
  return {
    city,
    total_matches: total,
    returned: page.length,
    closed_restaurants_skipped: closedSkipped,
    restaurants: page,
    blocked_matches: total === 0 ? [...blocked.values()] : [],
    notes: [
      ...(total === 0 && blocked.size ? ["Matching dishes exist but are blocked by this user's diet/allergens; see blocked_matches. Do not offer them."] : []),
      ...(user.city !== city ? [`Browsing ${city}; delivery is only available inside ${user.city} (the user's address city).`] : []),
    ],
  };
}

export interface MenuParams {
  restaurant_id: string;
  query?: string;
  veg_only?: boolean;
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  max_prep_minutes?: number;
  sort_by?: "rating" | "price" | "spice" | "prep";
}

export function getMenu(user: User, p: MenuParams) {
  const r = getRestaurant(String(p.restaurant_id ?? "").trim().toUpperCase());
  if (!r) throw notFound(`Restaurant ${p.restaurant_id}`, "Use search_restaurants to find valid restaurant ids.");
  const km = distanceKm(user, r);
  const qTokens = tokens(p.query);
  const all = getDishesFor(r.id);
  const items: DishRow[] = [];
  const blocked: { id: string; name: string; reason: string }[] = [];
  for (const d of all) {
    if (qTokens.length && !qTokens.every((t) => d.name.toLowerCase().includes(t))) continue;
    if (p.max_price !== undefined && d.price > p.max_price) continue;
    if (p.min_spice !== undefined && d.spice_level < p.min_spice) continue;
    if (p.max_spice !== undefined && d.spice_level > p.max_spice) continue;
    if (p.max_prep_minutes !== undefined && d.prep_minutes > p.max_prep_minutes) continue;
    if (p.veg_only && effectiveVegType(d) !== "veg") continue;
    const v = checkDish(user, d);
    if (v.length) { blocked.push({ id: d.id, name: d.name, reason: v[0]!.message }); continue; }
    items.push(d);
  }
  const sort = p.sort_by ?? "rating";
  items.sort((a, b) => sort === "price" ? a.price - b.price : sort === "spice" ? a.spice_level - b.spice_level : sort === "prep" ? a.prep_minutes - b.prep_minutes : b.rating - a.rating || a.price - b.price);
  const deliverable = user.city === r.city && km <= config.maxDeliveryKm;
  return {
    restaurant: {
      id: r.id, name: r.name, cuisine: r.cuisine, city: r.city, rating: r.rating, price_band: r.price_band,
      is_open: !!r.is_open, open_hours: r.open_hours, distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km),
      description: r.description, description_sanitized: !!r.description_flagged,
      can_order: !!r.is_open && deliverable,
      cannot_order_reason: !r.is_open ? "Restaurant is currently closed." : !deliverable ? `Outside delivery area for ${user.city}.` : undefined,
    },
    total_dishes: all.length,
    shown: items.length,
    dishes: items.map((d) => publicDish(d, km)),
    hidden_for_you_count: blocked.length,
    blocked_dishes: blocked.slice(0, 8),
  };
}
