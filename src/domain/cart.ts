import { db, tx } from "../db.js";
import { config } from "../config.js";
import { User } from "./auth.js";
import { DishRow, distanceKm, getDish, getRestaurant, publicDish } from "./catalog.js";
import { ToolError, notFound } from "./errors.js";
import { etaMinutes, travelMinutes } from "./geo.js";
import { checkDish } from "./policy.js";

export interface CartLine { dish: DishRow; quantity: number }

export function loadCart(userId: string): { restaurant_id: string | null; lines: CartLine[] } {
  const c = db().prepare("SELECT restaurant_id FROM carts WHERE user_id=?").get(userId) as any;
  const rows = db().prepare("SELECT dish_id, quantity FROM cart_items WHERE user_id=? ORDER BY rowid").all(userId) as any[];
  const lines: CartLine[] = [];
  for (const r of rows) {
    const dish = getDish(r.dish_id);
    if (dish) lines.push({ dish, quantity: r.quantity });
  }
  return { restaurant_id: lines.length ? (c?.restaurant_id ?? lines[0]!.dish.restaurant_id) : null, lines };
}

/** Deterministic fingerprint of what the user is about to pay for. A confirmation is only valid for this exact hash. */
export function cartHash(user: User, restaurantId: string, lines: CartLine[]): string {
  const norm = lines.map((l) => `${l.dish.id}:${l.quantity}:${l.dish.price}`).sort().join("|");
  return `${user.id}#${restaurantId}#${user.address}#${norm}`;
}

export function priceCart(user: User, lines: CartLine[], restaurantId: string | null) {
  const r = restaurantId ? getRestaurant(restaurantId) : null;
  const km = r ? distanceKm(user, r) : 0;
  const subtotal = lines.reduce((s, l) => s + l.dish.price * l.quantity, 0);
  const prep = lines.reduce((m, l) => Math.max(m, l.dish.prep_minutes), 0);
  return {
    subtotal,
    delivery_fee: 0, // dataset has no fee model; delivery is free so totals match what users ask for ("under ₹300")
    total: subtotal,
    prep_minutes: prep,
    travel_minutes: r ? travelMinutes(km) : 0,
    eta_minutes: lines.length ? etaMinutes(prep, km) : 0,
    km,
  };
}

/** Full cart view for assistants and the UI. Re-checks every line against the profile each time. */
export function viewCart(user: User) {
  const { restaurant_id, lines } = loadCart(user.id);
  const r = restaurant_id ? getRestaurant(restaurant_id) : null;
  const price = priceCart(user, lines, restaurant_id);
  const issues: string[] = [];
  if (r && !r.is_open) issues.push(`${r.name} is closed right now, so this cart cannot be ordered.`);
  for (const l of lines) for (const v of checkDish(user, l.dish)) issues.push(v.message);
  return {
    restaurant: r ? { id: r.id, name: r.name, cuisine: r.cuisine, is_open: !!r.is_open } : null,
    items: lines.map((l) => ({
      dish_id: l.dish.id,
      name: l.dish.name,
      quantity: l.quantity,
      unit_price: l.dish.price,
      line_total: l.dish.price * l.quantity,
      spice_level: l.dish.spice_level,
      veg_type: publicDish(l.dish, price.km).veg_type,
      prep_minutes: l.dish.prep_minutes,
    })),
    item_count: lines.reduce((s, l) => s + l.quantity, 0),
    subtotal: price.subtotal,
    delivery_fee: price.delivery_fee,
    total: price.total,
    eta_minutes: price.eta_minutes,
    budget: user.budget,
    over_budget: price.total > user.budget,
    issues,
    is_empty: lines.length === 0,
  };
}

export interface AddParams { dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean }

export function addToCart(user: User, p: AddParams) {
  const dish = getDish(String(p.dish_id ?? "").trim().toUpperCase());
  if (!dish) throw notFound(`Dish ${p.dish_id}`, "Get valid dish ids from get_menu or search_restaurants.");
  const mode = p.mode ?? "add";
  const qty = Math.floor(Number(p.quantity ?? 1));
  if (!Number.isFinite(qty) || qty < (mode === "set" ? 0 : 1) || qty > config.maxQtyPerLine) {
    throw new ToolError("INVALID_QUANTITY", `Quantity must be between ${mode === "set" ? 0 : 1} and ${config.maxQtyPerLine}.`);
  }
  const rest = getRestaurant(dish.restaurant_id)!;

  return tx(() => {
    const cur = loadCart(user.id);
    // Removing never needs safety checks.
    if (mode === "set" && qty === 0) {
      db().prepare("DELETE FROM cart_items WHERE user_id=? AND dish_id=?").run(user.id, dish.id);
      return finish(user);
    }
    // --- guardrails, in code ---
    const violations = checkDish(user, dish);
    if (violations.length) {
      const v = violations[0]!;
      throw new ToolError(v.code, v.message, "Do not add this dish. Tell the user why and suggest a safe alternative from get_menu (unsafe dishes are already filtered out there).", {
        dish_id: dish.id, dish_name: dish.name, ...(v.allergen ? { allergen: v.allergen } : {}),
      });
    }
    if (!rest.is_open) throw new ToolError("RESTAURANT_CLOSED", `${rest.name} is closed right now and cannot take orders.`, "Suggest an open restaurant via search_restaurants.", { restaurant_id: rest.id });
    if (rest.city !== user.city || distanceKm(user, rest) > config.maxDeliveryKm) {
      throw new ToolError("OUT_OF_DELIVERY_AREA", `${rest.name} does not deliver to the address in ${user.city}.`, "Search within the user's city.", { restaurant_id: rest.id });
    }
    if (cur.lines.length && cur.restaurant_id !== rest.id) {
      if (!p.replace_cart) {
        const other = getRestaurant(cur.restaurant_id!)!;
        throw new ToolError("CART_RESTAURANT_MISMATCH", `Your cart already has items from ${other.name}. A cart can hold one restaurant.`, "Ask the user whether to start a new cart; if yes call add_to_cart again with replace_cart=true.", { current_restaurant: other.id });
      }
      db().prepare("DELETE FROM cart_items WHERE user_id=?").run(user.id);
    }
    const existing = (db().prepare("SELECT quantity FROM cart_items WHERE user_id=? AND dish_id=?").get(user.id, dish.id) as any)?.quantity ?? 0;
    const newQty = mode === "set" ? qty : existing + qty;
    if (newQty > config.maxQtyPerLine) throw new ToolError("INVALID_QUANTITY", `At most ${config.maxQtyPerLine} of one dish per order.`);
    const others = (db().prepare("SELECT COALESCE(SUM(quantity),0) s FROM cart_items WHERE user_id=? AND dish_id!=?").get(user.id, dish.id) as any).s;
    if (others + newQty > config.maxItemsPerCart) throw new ToolError("CART_TOO_LARGE", `A cart can hold at most ${config.maxItemsPerCart} items.`);
    db().prepare("INSERT INTO cart_items (user_id,dish_id,quantity) VALUES (?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity=excluded.quantity").run(user.id, dish.id, newQty);
    db().prepare("INSERT INTO carts (user_id,restaurant_id,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET restaurant_id=excluded.restaurant_id, updated_at=excluded.updated_at").run(user.id, rest.id, Date.now());
    return finish(user);
  });
}

function finish(user: User) {
  const left = (db().prepare("SELECT COUNT(*) c FROM cart_items WHERE user_id=?").get(user.id) as any).c;
  if (!left) db().prepare("DELETE FROM carts WHERE user_id=?").run(user.id);
  else db().prepare("UPDATE carts SET updated_at=? WHERE user_id=?").run(Date.now(), user.id);
  return viewCart(user);
}

export function clearCart(user: User) {
  db().prepare("DELETE FROM cart_items WHERE user_id=?").run(user.id);
  db().prepare("DELETE FROM carts WHERE user_id=?").run(user.id);
  return viewCart(user);
}

/** Used inside an existing transaction (place_order). */
export function clearCartInTx(userId: string) {
  db().prepare("DELETE FROM cart_items WHERE user_id=?").run(userId);
  db().prepare("DELETE FROM carts WHERE user_id=?").run(userId);
}
