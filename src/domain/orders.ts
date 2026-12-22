import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { db, tx } from "../db.js";
import { config } from "../config.js";
import { User } from "./auth.js";
import { cartHash, clearCartInTx, loadCart, priceCart } from "./cart.js";
import { distanceKm, getRestaurant } from "./catalog.js";
import { ToolError, notFound } from "./errors.js";
import { checkDish } from "./policy.js";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | "CANCELLED";
/** Cancellation is only possible before the kitchen starts cooking. */
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(1000);

export type OverrideReason = "HIGH_VALUE" | "OVER_BUDGET" | "OVER_REQUEST_CAP";

// ---------------------------------------------------------------- preview

export function previewOrder(user: User, p: { max_total?: number } = {}) {
  const cart = loadCart(user.id);
  if (!cart.lines.length || !cart.restaurant_id) throw new ToolError("CART_EMPTY", "Your cart is empty.", "Add dishes with add_to_cart first.");
  const rest = getRestaurant(cart.restaurant_id)!;
  assertOrderable(user, rest, cart.lines);
  const price = priceCart(user, cart.lines, rest.id);

  const reasons: OverrideReason[] = [];
  if (price.total > config.highValueThreshold) reasons.push("HIGH_VALUE");
  if (price.total > user.budget) reasons.push("OVER_BUDGET");
  if (p.max_total !== undefined && price.total > p.max_total) reasons.push("OVER_REQUEST_CAP");

  const id = `cnf_${randomBytes(16).toString("hex")}`;
  const now = Date.now();
  const expires = now + config.confirmTtlSec * 1000;
  const items = cart.lines.map((l) => ({ dish_id: l.dish.id, name: l.dish.name, quantity: l.quantity, unit_price: l.dish.price, line_total: l.dish.price * l.quantity }));
  const snapshot = { restaurant: { id: rest.id, name: rest.name }, items, ...price, km: undefined, address: user.address };

  tx(() => {
    // A new preview supersedes any earlier one: only the latest preview can ever be placed.
    db().prepare("UPDATE confirmations SET superseded=1 WHERE user_id=? AND used_at IS NULL").run(user.id);
    db().prepare("INSERT INTO confirmations (id,user_id,cart_hash,snapshot,total,override_reasons,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, user.id, cartHash(user, rest.id, cart.lines), JSON.stringify(snapshot), price.total, JSON.stringify(reasons), now, expires);
  });

  return {
    confirmation_id: id,
    expires_at: new Date(expires).toISOString(),
    expires_in_seconds: config.confirmTtlSec,
    restaurant: { id: rest.id, name: rest.name },
    items,
    subtotal: price.subtotal,
    delivery_fee: price.delivery_fee,
    total: price.total,
    eta_minutes: price.eta_minutes,
    delivery_address: user.address,
    budget: user.budget,
    requires_explicit_override: reasons.length > 0,
    override_reasons: reasons,
    next_step: reasons.length
      ? `Show this preview and ask the user to confirm AGAIN, stating the total (₹${price.total}) and why: ${reasons.join(", ")}. Only after an explicit yes call place_order with this confirmation_id and confirm_override=true.`
      : "Show this preview to the user and wait for an explicit yes. Only then call place_order with this confirmation_id.",
  };
}

function assertOrderable(user: User, rest: NonNullable<ReturnType<typeof getRestaurant>>, lines: ReturnType<typeof loadCart>["lines"]) {
  if (!rest.is_open) throw new ToolError("RESTAURANT_CLOSED", `${rest.name} is closed right now and cannot take orders.`, "Suggest an open restaurant.", { restaurant_id: rest.id });
  if (rest.city !== user.city || distanceKm(user, rest) > config.maxDeliveryKm) throw new ToolError("OUT_OF_DELIVERY_AREA", `${rest.name} does not deliver to your address.`);
  if (!user.address) throw new ToolError("NO_ADDRESS", "Add a delivery address to your profile first.");
  // Defence in depth: the profile may have changed since the dish was added.
  for (const l of lines) {
    const v = checkDish(user, l.dish);
    if (v.length) throw new ToolError(v[0]!.code, v[0]!.message, "Remove this dish with add_to_cart (mode=set, quantity=0) and pick a safe alternative.", { dish_id: l.dish.id });
  }
}

// ---------------------------------------------------------------- place

/**
 * place_order never trusts the caller. It requires a confirmation id that
 *  1. exists and belongs to THIS user,
 *  2. was issued by the most recent preview (not superseded),
 *  3. has not expired and has not been used,
 *  4. still matches the cart byte-for-byte (any edit after preview invalidates it),
 * and, for high-value / over-budget orders, an explicit second confirmation flag.
 * The id is burned in the same transaction that creates the order, so a double submit cannot double-order.
 */
export function placeOrder(user: User, p: { confirmation_id: string; confirm_override?: boolean }) {
  const id = String(p.confirmation_id ?? "").trim();
  if (!id) throw new ToolError("CONFIRMATION_REQUIRED", "place_order needs the confirmation_id returned by preview_order.", "Call preview_order, show it to the user, and wait for yes.");

  const order = tx(() => {
    const c = db().prepare("SELECT * FROM confirmations WHERE id=? AND user_id=?").get(id, user.id) as any;
    if (!c) throw new ToolError("CONFIRMATION_INVALID", "Unknown confirmation id.", "Call preview_order to get a fresh confirmation_id.");
    if (c.used_at) throw new ToolError("CONFIRMATION_ALREADY_USED", "This confirmation was already used.", "Do not place the order again. Use track_order.", { order_id: c.order_id });
    if (c.superseded) throw new ToolError("CONFIRMATION_SUPERSEDED", "A newer preview replaced this one.", "Call preview_order again and re-confirm with the user.");
    if (c.expires_at < Date.now()) throw new ToolError("CONFIRMATION_EXPIRED", "This confirmation expired.", "Call preview_order again and re-confirm with the user.");

    const cart = loadCart(user.id);
    if (!cart.lines.length || !cart.restaurant_id) throw new ToolError("CART_EMPTY", "Your cart is empty.");
    if (cartHash(user, cart.restaurant_id, cart.lines) !== c.cart_hash) {
      throw new ToolError("CART_CHANGED", "The cart changed after the preview, so the confirmation is no longer valid.", "Call preview_order again and show the user the updated cart.");
    }
    const rest = getRestaurant(cart.restaurant_id)!;
    assertOrderable(user, rest, cart.lines);

    const reasons: OverrideReason[] = JSON.parse(c.override_reasons);
    if (reasons.length && p.confirm_override !== true) {
      throw new ToolError("OVERRIDE_REQUIRED", `This order needs a second explicit confirmation (${reasons.join(", ")}). Total ₹${c.total}.`,
        "Ask the user again, stating the total. Only if they clearly say yes, call place_order with confirm_override=true.", { reasons, total: c.total });
    }

    const burned = db().prepare("UPDATE confirmations SET used_at=? WHERE id=? AND used_at IS NULL").run(Date.now(), id);
    if (Number(burned.changes) !== 1) throw new ToolError("CONFIRMATION_ALREADY_USED", "This confirmation was already used.");

    const price = priceCart(user, cart.lines, rest.id);
    const now = Date.now();
    const at = (simMinutes: number) => now + Math.round((simMinutes * 60_000) / config.simSpeed);
    const orderId = `ORD-${randomBytes(4).toString("hex").toUpperCase()}`;
    const items = cart.lines.map((l) => ({ dish_id: l.dish.id, name: l.dish.name, quantity: l.quantity, unit_price: l.dish.price, line_total: l.dish.price * l.quantity }));
    db().prepare(
      `INSERT INTO orders (id,user_id,restaurant_id,items,subtotal,total,eta_minutes,prep_minutes,address,status,confirmation_id,placed_at,accepted_at,preparing_at,ofd_at,delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(orderId, user.id, rest.id, JSON.stringify(items), price.subtotal, price.total, price.eta_minutes, price.prep_minutes, user.address, "PLACED", id, now,
      at(price.eta_minutes * 0.05), at(price.eta_minutes * 0.12), at(price.prep_minutes), at(price.eta_minutes));
    db().prepare("INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)").run(orderId, "PLACED", now);
    db().prepare("UPDATE confirmations SET order_id=? WHERE id=?").run(orderId, id);
    clearCartInTx(user.id);
    return orderId;
  });

  orderEvents.emit("update", { orderId: order, userId: user.id, status: "PLACED" });
  return trackOrder(user, { order_id: order });
}

// ---------------------------------------------------------------- simulator

/** Status implied by the clock. The simulator is a pure function of time, so it survives restarts. */
function dueStatus(o: any, now: number): OrderStatus {
  if (o.cancelled_at) return "CANCELLED";
  if (now >= o.delivered_at) return "DELIVERED";
  if (now >= o.ofd_at) return "OUT_FOR_DELIVERY";
  if (now >= o.preparing_at) return "PREPARING";
  if (now >= o.accepted_at) return "ACCEPTED";
  return "PLACED";
}
const STAGE_TIME: Record<string, string> = { ACCEPTED: "accepted_at", PREPARING: "preparing_at", OUT_FOR_DELIVERY: "ofd_at", DELIVERED: "delivered_at" };

/** Persist any transitions that are due (recording each intermediate step) and emit events. */
export function syncOrder(row: any): any {
  if (row.status === "CANCELLED" || row.status === "DELIVERED") return row;
  const now = Date.now();
  const due = dueStatus(row, now);
  if (due === row.status) return row;
  const from = ORDER_STATUSES.indexOf(row.status);
  const to = ORDER_STATUSES.indexOf(due as any);
  for (let i = from + 1; i <= to; i++) {
    const s = ORDER_STATUSES[i]!;
    db().prepare("INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)").run(row.id, s, row[STAGE_TIME[s]!]);
    orderEvents.emit("update", { orderId: row.id, userId: row.user_id, status: s });
  }
  db().prepare("UPDATE orders SET status=? WHERE id=?").run(due, row.id);
  return { ...row, status: due };
}

let ticker: NodeJS.Timeout | null = null;
export function startSimulator() {
  if (ticker) return;
  ticker = setInterval(() => {
    try {
      const rows = db().prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all();
      for (const r of rows) syncOrder(r);
      db().prepare("DELETE FROM tokens WHERE expires_at < ?").run(Date.now());
    } catch (e) { console.error("simulator tick failed", e); }
  }, 1000);
  ticker.unref();
}
export function stopSimulator() { if (ticker) clearInterval(ticker); ticker = null; }

/** Dev/test hook: jump an order to its next stage immediately. */
export function advanceOrder(orderId: string) {
  const row = db().prepare("SELECT * FROM orders WHERE id=?").get(orderId) as any;
  if (!row) throw notFound(`Order ${orderId}`);
  if (row.status === "CANCELLED" || row.status === "DELIVERED") return syncOrder(row);
  const next = ORDER_STATUSES[ORDER_STATUSES.indexOf(row.status) + 1]!;
  const col = STAGE_TIME[next]!;
  const now = Date.now();
  db().prepare(`UPDATE orders SET ${col}=? WHERE id=?`).run(now, orderId);
  // keep later stage timestamps monotonic
  for (const c of ["accepted_at", "preparing_at", "ofd_at", "delivered_at"]) db().prepare(`UPDATE orders SET ${c}=MAX(${c}, ?) WHERE id=? AND ${c} < ?`).run(now, orderId, now);
  return syncOrder(db().prepare("SELECT * FROM orders WHERE id=?").get(orderId));
}

// ---------------------------------------------------------------- track / cancel / list

function orderView(row: any) {
  const rest = getRestaurant(row.restaurant_id)!;
  const now = Date.now();
  const history = (db().prepare("SELECT status, at FROM order_events WHERE order_id=? ORDER BY at, rowid").all(row.id) as any[]).map((e) => ({ status: e.status, at: new Date(e.at).toISOString() }));
  const remainingSim = row.status === "DELIVERED" || row.status === "CANCELLED" ? 0 : Math.max(0, Math.ceil(((row.delivered_at - now) / 60_000) * config.simSpeed));
  return {
    order_id: row.id,
    status: row.status as OrderStatus,
    restaurant: { id: rest.id, name: rest.name },
    items: JSON.parse(row.items),
    total: row.total,
    delivery_address: row.address,
    eta_minutes: row.eta_minutes,
    minutes_remaining: remainingSim,
    can_cancel: CANCELLABLE.includes(row.status),
    placed_at: new Date(row.placed_at).toISOString(),
    cancel_reason: row.cancel_reason ?? undefined,
    history,
  };
}

function findOrder(user: User, orderId?: string) {
  const row = orderId
    ? db().prepare("SELECT * FROM orders WHERE id=? AND user_id=?").get(String(orderId).trim().toUpperCase(), user.id)
    : db().prepare("SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 1").get(user.id);
  if (!row) throw notFound(orderId ? `Order ${orderId}` : "Order", orderId ? "Check the order id." : "You have not placed any orders yet.");
  return syncOrder(row);
}

export const trackOrder = (user: User, p: { order_id?: string }) => orderView(findOrder(user, p.order_id));

export function cancelOrder(user: User, p: { order_id: string; reason?: string }) {
  const out = tx(() => {
    const row = syncOrder(findOrder(user, p.order_id));
    if (row.status === "CANCELLED") throw new ToolError("ALREADY_CANCELLED", "This order is already cancelled.");
    if (!CANCELLABLE.includes(row.status)) {
      throw new ToolError("CANNOT_CANCEL", `Order is already ${row.status.replace(/_/g, " ").toLowerCase()} and can no longer be cancelled.`, "Only PLACED or ACCEPTED orders can be cancelled.", { status: row.status });
    }
    const now = Date.now();
    db().prepare("UPDATE orders SET status='CANCELLED', cancelled_at=?, cancel_reason=? WHERE id=?").run(now, String(p.reason ?? "Cancelled by customer").slice(0, 200), row.id);
    db().prepare("INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)").run(row.id, "CANCELLED", now);
    return row.id as string;
  });
  orderEvents.emit("update", { orderId: out, userId: user.id, status: "CANCELLED" });
  return trackOrder(user, { order_id: out });
}

export function listOrders(user: User, limit = 20) {
  const rows = db().prepare("SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT ?").all(user.id, limit);
  return rows.map((r) => orderView(syncOrder(r)));
}

/** Preference memory (G2): what this user usually orders. */
export function usualOrders(user: User) {
  const rows = db().prepare("SELECT * FROM orders WHERE user_id=? AND status!='CANCELLED' ORDER BY placed_at DESC LIMIT 30").all(user.id) as any[];
  const byRest = new Map<string, { restaurant_id: string; name: string; count: number; items: Map<string, { dish_id: string; name: string; quantity: number; n: number }> }>();
  for (const r of rows) {
    const rest = getRestaurant(r.restaurant_id)!;
    const e = byRest.get(rest.id) ?? { restaurant_id: rest.id, name: rest.name, count: 0, items: new Map() };
    e.count++;
    for (const it of JSON.parse(r.items)) {
      const x = e.items.get(it.dish_id) ?? { dish_id: it.dish_id, name: it.name, quantity: it.quantity, n: 0 };
      x.n++;
      e.items.set(it.dish_id, x);
    }
    byRest.set(rest.id, e);
  }
  const top = [...byRest.values()].sort((a, b) => b.count - a.count)[0];
  if (!top) return null;
  const items = [...top.items.values()].sort((a, b) => b.n - a.n).slice(0, 3);
  return { restaurant_id: top.restaurant_id, restaurant: top.name, times_ordered: top.count, items };
}

export const hashForTests = (s: string) => createHash("sha256").update(s).digest("hex");
