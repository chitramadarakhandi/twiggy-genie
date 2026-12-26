import { Router } from "express";
import { config } from "../config.js";
import { createEvalUser, createMcpToken, login, logout, signup, updateProfile } from "../domain/auth.js";
import { addToCart, clearCart, viewCart } from "../domain/cart.js";
import { getMenu, searchRestaurants } from "../domain/catalog.js";
import { ToolError } from "../domain/errors.js";
import { advanceOrder, cancelOrder, listOrders, orderEvents, placeOrder, previewOrder, trackOrder, usualOrders } from "../domain/orders.js";
import { addGroupItem, checkoutGroup, createGroup, groupMenu, groupSummary } from "../domain/groups.js";
import { h, rateLimit, requireAuth } from "./http.js";

const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
const bool = (v: unknown) => (v === undefined ? undefined : v === "1" || v === "true" || v === true);

export const publicUser = (u: any) => ({ id: u.id, email: u.email, name: u.name, diet: u.diet, allergens: u.allergens, custom_allergens: u.custom_allergens, city: u.city, address: u.address, lat: u.lat, lng: u.lng, budget: u.budget });

export function apiRouter(): Router {
  const r = Router();

  // ---- auth & profile (M1)
  r.post("/auth/signup", rateLimit("auth", 20), h((req) => { const { user, token } = signup(req.body ?? {}); return { token, user: publicUser(user) }; }));
  r.post("/auth/login", rateLimit("auth", 30), h((req) => { const { user, token } = login(req.body?.email, req.body?.password); return { token, user: publicUser(user) }; }));
  r.post("/auth/logout", requireAuth, h((req) => { logout(req.token); return { ok: true }; }));
  r.get("/me", requireAuth, h((req) => ({ user: publicUser(req.user), usual: usualOrders(req.user) })));
  r.put("/me", requireAuth, h((req) => ({ user: publicUser(updateProfile(req.user, req.body ?? {})) })));
  r.post("/me/mcp-token", requireAuth, h((req) => ({ token: createMcpToken(req.user), note: "Use as 'Authorization: Bearer <token>' against POST /mcp. Generating a new token revokes the old one." })));

  // ---- the contract endpoint the organisers' tests use
  r.post("/eval/token", rateLimit("eval", 300), h((req) => {
    if (!config.enableEvalToken) throw new ToolError("DISABLED", "Eval tokens are disabled on this deployment.", undefined, undefined, 404);
    const { token, user } = createEvalUser(req.body ?? {});
    return { token, user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } };
  }));

  // ---- commerce API (M2)
  r.get("/restaurants", requireAuth, h((req) => searchRestaurants(req.user, {
    query: req.query.query as string, cuisine: req.query.cuisine as string, city: req.query.city as string,
    veg_only: bool(req.query.veg_only), max_price: num(req.query.max_price), min_rating: num(req.query.min_rating),
    max_eta_minutes: num(req.query.max_eta_minutes), min_spice: num(req.query.min_spice), max_spice: num(req.query.max_spice),
    include_closed: bool(req.query.include_closed), sort_by: req.query.sort_by as any, limit: num(req.query.limit),
  })));
  r.get("/restaurants/:id/menu", requireAuth, h((req) => getMenu(req.user, {
    restaurant_id: req.params.id, query: req.query.query as string, veg_only: bool(req.query.veg_only), max_price: num(req.query.max_price),
    min_spice: num(req.query.min_spice), max_spice: num(req.query.max_spice), max_prep_minutes: num(req.query.max_prep_minutes), sort_by: req.query.sort_by as any,
  })));

  r.get("/cart", requireAuth, h((req) => viewCart(req.user)));
  r.post("/cart/items", requireAuth, h((req) => addToCart(req.user, req.body ?? {})));
  r.delete("/cart", requireAuth, h((req) => clearCart(req.user)));

  r.post("/orders/preview", requireAuth, h((req) => previewOrder(req.user, req.body ?? {})));
  r.post("/orders", requireAuth, h((req) => placeOrder(req.user, req.body ?? {})));
  r.get("/orders", requireAuth, h((req) => ({ orders: listOrders(req.user) })));
  r.get("/orders/:id", requireAuth, h((req) => trackOrder(req.user, { order_id: req.params.id })));
  r.post("/orders/:id/cancel", requireAuth, h((req) => cancelOrder(req.user, { order_id: req.params.id, reason: req.body?.reason })));

  /** Live tracking over Server-Sent Events (G3). Uses fetch+headers client-side, so the bearer token is not put in a URL. */
  r.get("/orders/:id/stream", requireAuth, (req: any, res) => {
    let snap;
    try { snap = trackOrder(req.user, { order_id: req.params.id }); } catch (e) { return void res.status(404).json({ error: { code: "NOT_FOUND", message: "Order not found." } }); }
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const send = (o: unknown) => res.write(`event: order\ndata: ${JSON.stringify(o)}\n\n`);
    send(snap);
    const finished = (s: string) => s === "DELIVERED" || s === "CANCELLED";
    if (finished(snap.status)) return void res.end();
    const onUpdate = (e: { orderId: string; userId: string }) => {
      if (e.orderId !== snap.order_id || e.userId !== req.user.id) return;
      const s = trackOrder(req.user, { order_id: snap.order_id });
      send(s);
      if (finished(s.status)) cleanup();
    };
    const ping = setInterval(() => res.write(": ping\n\n"), 15000);
    const cleanup = () => { clearInterval(ping); orderEvents.off("update", onUpdate); res.end(); };
    orderEvents.on("update", onUpdate);
    req.on("close", () => { clearInterval(ping); orderEvents.off("update", onUpdate); });
  });

  // ---- group orders (bonus): guests use the public endpoints, only the host can check out
  r.post("/groups", requireAuth, h((req) => createGroup(req.user, req.body?.restaurant_id)));
  r.get("/groups/:code/menu", rateLimit("groupread", 120), h((req) => groupMenu(req.params.code, req.query.diet, String(req.query.allergens ?? "").split(","))));
  r.get("/groups/:code", rateLimit("groupread", 120), h((req) => groupSummary(req.params.code)));
  r.post("/groups/:code/items", rateLimit("groupadd", 60), h((req) => addGroupItem(req.params.code, req.body ?? {})));
  r.post("/groups/:code/checkout", requireAuth, h((req) => checkoutGroup(req.user, req.params.code)));

  if (config.enableDevEndpoints) {
    r.post("/dev/orders/:id/advance", requireAuth, h((req) => { advanceOrder(req.params.id); return trackOrder(req.user, { order_id: req.params.id }); }));
  }
  return r;
}
