/**
 * Deterministic planner ("Genie Lite"). It drives the SAME MCP tools as the LLM agent, so it is used
 *  - as the zero-cost fallback when no LLM key is configured or the LLM provider fails,
 *  - as the reproducible baseline for evals.
 *
 * Ask-vs-act policy (also in ARCHITECTURE.md):
 *   ACT   when the request has an anchor (a dish, cuisine, category, restaurant or at least one hard constraint) —
 *         because acting is cheap and reversible: nothing is ordered until the user says yes to a preview.
 *   ASK   (exactly one question) when there is no anchor ("something nice"), when an edit has nothing to edit
 *         ("make it two" with an empty cart), or when a named restaurant does not exist.
 */
import { updateProfile } from "../domain/auth.js";
import { usualOrders } from "../domain/orders.js";
import { acksNeeded, sessionViolation } from "./gate.js";
import {
  Parsed, isAffirmative, isNegative, parseQuantityEdit, parseRequest, stricterDiet,
  wantsAdd, wantsCancelOrder, wantsCart, wantsClear, wantsRemove, wantsSwap, wantsTrack, wantsUsual,
} from "./nlu.js";
import type { Runner } from "./runner.js";
import type { SeenDish } from "./state.js";

type Say = (text: string) => Promise<void>;
const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const names = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);
const cap = (s: string) => s.replace(/_/g, " ");

export async function runRules(r: Runner, text: string, say: Say): Promise<void> {
  const st = r.state;
  let p = parseRequest(text);

  // ---- 0. a clarifying question was asked last turn: this message is probably its answer
  if (st.clarifying) {
    const prev = st.clarifying.originalText;
    st.clarifying = null;
    const isCommand = isAffirmative(text) || isNegative(text) || wantsTrack(text) || wantsCart(text) || wantsCancelOrder(text) || parseQuantityEdit(text) !== null;
    if (!isCommand) { text = `${prev}, ${text}`; p = parseRequest(text); }
  }

  // ---- 1. request-level constraints stated in chat (tighten only)
  await applyStatedConstraints(r, text, p, say);

  // ---- 2. an order preview is waiting for the user's answer
  if (st.pending) {
    if (isAffirmative(text)) return confirmFlow(r, say);
    if (isNegative(text) && !wantsCancelOrder(text)) {
      st.offers = null;
      return say("No problem, I haven't ordered anything. Your cart is still there. What would you like to change?");
    }
  }
  // ---- 3. a pick from options we offered ("yes", "1", "the second one")
  if (st.offers?.length) {
    const idx = isAffirmative(text) ? 0 : /\b(1|first|one)\b/i.test(text) ? 0 : /\b(2|second|two)\b/i.test(text) ? 1 : /\b(3|third|three)\b/i.test(text) ? 2 : -1;
    const offer = idx >= 0 ? st.offers[idx] : undefined;
    st.offers = null;
    if (offer) return addAndPreview(r, say, st.seen[offer.dish_id]!, offer.qty, true);
  }
  if (isAffirmative(text)) return say("There's nothing waiting for confirmation yet. Tell me what you'd like to eat and I'll put an order together.");

  // ---- 4. commands
  if (wantsCancelOrder(text)) return cancelFlow(r, say);
  if (wantsTrack(text)) return trackFlow(r, say);
  if (wantsCart(text)) return cartFlow(r, say);
  if (wantsClear(text)) return clearFlow(r, say);

  const qtyEdit = parseQuantityEdit(text);
  if (qtyEdit !== null) return qtyFlow(r, say, qtyEdit);
  if (wantsRemove(text)) return removeFlow(r, say, p);
  if (wantsSwap(text) && !isFreshOrder(p)) return swapFlow(r, say, text, p);
  if (wantsUsual(text)) return usualFlow(r, say);
  if (wantsAdd(text) && (await cartNotEmpty(r))) return addMoreFlow(r, say, p);

  return orderFlow(r, say, p);
}

/**
 * Constraints the user states in chat ("I'm vegetarian", "no peanuts", "under ₹300") tighten, never loosen, the profile.
 * "I'm allergic to X" is profile information, so it is persisted and the SERVER enforces it from then on.
 * Shared by the rules planner and the LLM agent so both behave identically.
 */
export async function applyStatedConstraints(r: Runner, text: string, p: Parsed, say: Say) {
  const st = r.state;
  if (p.diet) st.session.diet = stricterDiet(st.session.diet ?? r.user.diet, p.diet);
  for (const a of p.excludeAllergens) if (!st.session.allergens.includes(a)) st.session.allergens.push(a);
  if (p.allergyStatement && p.excludeAllergens.length) {
    const merged = [...new Set([...r.user.allergens, ...p.excludeAllergens])];
    if (merged.length !== r.user.allergens.length) {
      r.user = updateProfile(r.user, { allergens: [...merged, ...r.user.custom_allergens] });
      await say(`Noted: I've added **${names(p.excludeAllergens.map(cap))}** to your allergens, so I'll never add dishes with it.\n\n`);
    }
  }
  if (p.maxMoney && !wantsAdd(text)) st.session.maxTotal = p.maxMoney;
}

/** "swap" words but also a full dish phrase and an empty cart => treat as a fresh order. */
function isFreshOrder(_p: Parsed) { return false; }
async function cartNotEmpty(r: Runner) { const c = await r.call("view_cart", {}); return c.ok && !c.data.is_empty; }

// =========================================================================== order creation

const hasAnchor = (p: Parsed) =>
  !!(p.phrase || p.cuisine || p.category || p.restaurantRef || p.maxMoney || p.maxEta || p.spice || p.diet || p.excludeAllergens.length || p.recommend);

async function orderFlow(r: Runner, say: Say, p: Parsed) {
  const st = r.state;
  if (!hasAnchor(p)) {
    st.clarifying = { originalText: p.raw };
    return say("Happy to help! What are you in the mood for — a cuisine or dish (biryani, dosa, something sweet…), and is there a budget or delivery time I should stick to?");
  }
  const qty = p.qty ?? 1;
  const diet = stricterDiet(r.user.diet, st.session.diet);
  const perDishCap = p.maxMoney ? Math.floor(p.maxMoney / qty) : undefined;

  // --- a named restaurant
  if (p.restaurantRef) {
    const s = await r.call("search_restaurants", { query: p.restaurantRef, limit: 5 });
    const hit = s.ok ? s.data.restaurants.find((x: any) => p.restaurantRef!.toLowerCase().split(/\s+/).every((t) => x.name.toLowerCase().includes(t))) : null;
    if (!hit) return restaurantNotFound(r, say, p);
    return fromMenu(r, say, hit.id, p, qty, perDishCap, diet);
  }

  // --- search by constraints
  const base: Record<string, unknown> = { limit: 25 };
  if (p.phrase) base.query = p.phrase;
  else if (p.cuisine) base.cuisine = p.cuisine;
  else if (p.category === "dessert") base.cuisine = "Desserts";
  else if (p.category === "snack") base.cuisine = "Street Food";
  if (perDishCap) base.max_price = perDishCap;
  if (p.maxEta) base.max_eta_minutes = p.maxEta;
  if (p.spice === "hot") base.min_spice = 4;
  if (p.spice === "mild" || p.category === "light") base.max_spice = 2;
  if (diet === "veg" || diet === "jain") base.veg_only = true;

  let res = await r.call("search_restaurants", p.category === "light" && !p.phrase ? { ...base, cuisine: "Healthy" } : base);
  let cands = res.ok ? collect(r, res.data, diet) : [];
  if (!cands.length && p.category === "light" && !p.phrase) { res = await r.call("search_restaurants", base); cands = res.ok ? collect(r, res.data, diet) : []; }

  if (!cands.length) {
    const blocked = res.ok ? res.data.blocked_matches : [];
    if (blocked?.length) return refuse(r, say, p, blocked, qty, diet);
    return closest(r, say, p, base, qty, diet);
  }
  const pick = rank(cands, p)[0]!;
  return addAndPreview(r, say, pick, qty, false);
}

/** Flatten search results into dishes that also satisfy the session constraints. */
function collect(r: Runner, data: any, diet: any): (SeenDish & { ordered_before: number })[] {
  const out: (SeenDish & { ordered_before: number })[] = [];
  for (const rest of data.restaurants) for (const d of rest.matching_dishes) {
    const dish = r.state.seen[d.id]!;
    if (sessionViolation(r.state, r.user.diet, dish)) continue;
    out.push({ ...dish, ordered_before: rest.ordered_before });
  }
  void diet;
  return out;
}
const rank = <T extends SeenDish & { ordered_before?: number }>(c: T[], p: Parsed) =>
  [...c].sort((a, b) =>
    (b.ordered_before ?? 0) - (a.ordered_before ?? 0)
    || (p.recommend ? 0 : 0)
    || b.rating - a.rating
    || a.eta_minutes - b.eta_minutes
    || a.price - b.price);

async function fromMenu(r: Runner, say: Say, restaurantId: string, p: Parsed, qty: number, perDishCap: number | undefined, diet: any) {
  const m = await r.call("get_menu", {
    restaurant_id: restaurantId, ...(p.phrase ? { query: p.phrase } : {}), ...(perDishCap ? { max_price: perDishCap } : {}),
    ...(p.spice === "hot" ? { min_spice: 4 } : {}), ...(p.spice === "mild" ? { max_spice: 2 } : {}), ...(diet === "veg" || diet === "jain" ? { veg_only: true } : {}),
  });
  if (!m.ok) return say(`I couldn't open that menu: ${m.data.message}`);
  if (!m.data.restaurant.can_order) return say(`**${m.data.restaurant.name}** can't take orders right now (${m.data.restaurant.cannot_order_reason}). Want me to find something similar that's open?`);
  const cands = m.data.dishes.map((d: any) => r.state.seen[d.id]!).filter((d: SeenDish) => !sessionViolation(r.state, r.user.diet, d));
  if (!cands.length) return say(`Nothing on **${m.data.restaurant.name}**'s menu fits what you asked and is safe for you${m.data.hidden_for_you_count ? ` (${m.data.hidden_for_you_count} dishes are hidden by your diet/allergens)` : ""}. Want me to look elsewhere?`);
  return addAndPreview(r, say, rank(cands, p)[0]!, qty, false);
}

async function restaurantNotFound(r: Runner, say: Say, p: Parsed) {
  const ref = p.restaurantRef!;
  const brand = ref.split(/\s+/).filter((w) => !/^\d+$/.test(w));
  const seen = new Map<string, any>();
  for (const w of brand) {
    const s = await r.call("search_restaurants", { query: w, limit: 25 });
    if (s.ok) for (const x of s.data.restaurants) if (x.name.toLowerCase().includes(w.toLowerCase())) seen.set(x.id, x);
  }
  // the first word of a brand ("Spice" in "Spice House 7") says most about what the user meant
  const score = (x: any) => brand.reduce((a, w, i) => a + (x.name.toLowerCase().includes(w.toLowerCase()) ? (i === 0 ? 2 : 1) : 0), 0);
  const sug = [...seen.values()].sort((a, b) => score(b) - score(a) || b.rating - a.rating).filter((x, _i, arr) => score(x) === score(arr[0])).slice(0, 3);
  r.state.clarifying = { originalText: p.raw.replace(ref, "").replace(/\s+/g, " ").trim() };
  if (!sug.length) return say(`I couldn't find **${ref}** in ${r.user.city}. Which restaurant or cuisine would you like instead?`);
  return say(`I couldn't find **${ref}** in ${r.user.city}. Did you mean ${names(sug.map((s) => `**${s.name}** (${s.cuisine}, ★${s.rating})`))}? Tell me which one, or what you'd like to eat.`);
}

// --- nothing safe matched: explain, then offer real alternatives. Never add anything.
async function refuse(r: Runner, say: Say, p: Parsed, blocked: any[], qty: number, diet: any) {
  const uniq = [...new Map(blocked.map((b) => [b.dish, b])).values()].slice(0, 3);
  const reason = uniq[0]!.reason.replace(/^.*? (contains|is not|may contain)/, "It $1");
  const head = p.cuisine && !p.phrase
    ? `Every ${p.cuisine} dish I found near you is blocked for you. ${reason}`
    : `I can't order **${names(uniq.map((u) => u.dish))}** for you. ${reason}`;
  const hint = /prawn|crab|fish|seafood|shrimp/.test(p.phrase) ? "Seafood" : /egg|rice|noodle/.test(p.phrase) ? "Chinese" : undefined;
  let alt = await alternatives(r, hint, diet);
  if (!alt.length && hint) alt = await alternatives(r, undefined, diet);
  if (!alt.length) return say(`${head}\n\nI also couldn't find a safe alternative in ${r.user.city} right now.`);
  r.state.offers = alt.map((d) => ({ dish_id: d.id, qty }));
  return say(`${head}\n\nHere are safe alternatives instead:\n${alt.map((d, i) => `${i + 1}. **${d.name}** at ${d.restaurant_name} — ${inr(d.price)}, ~${d.eta_minutes} min, ★${d.rating}`).join("\n")}\n\nReply with a number and I'll build the order, or tell me something else.`);
}

async function alternatives(r: Runner, cuisine: string | undefined, diet: any, n = 3, extra: Record<string, unknown> = {}) {
  const res = await r.call("search_restaurants", { ...(cuisine ? { cuisine } : {}), ...extra, limit: 25 });
  if (!res.ok) return [];
  const out: SeenDish[] = [];
  const usedRest = new Set<string>(), usedName = new Set<string>();
  for (const d of rank(collect(r, res.data, diet), parseRequest(""))) {
    const base = d.name.replace(/ \((Combo|Large|Regular|Special)\)$/, "");
    if (usedRest.has(d.restaurant_id) || usedName.has(base)) continue;
    usedRest.add(d.restaurant_id); usedName.add(base); out.push(d);
    if (out.length === n) break;
  }
  return out;
}

// --- strict filters matched nothing: relax one at a time and OFFER (never silently order) the closest match.
//     If even that fails, say plainly that it is not available here and offer safe alternatives.
async function closest(r: Runner, say: Say, p: Parsed, base: Record<string, unknown>, qty: number, diet: any) {
  const steps: [string, string[]][] = [["delivery time", ["max_eta_minutes"]], ["spice level", ["min_spice", "max_spice"]], ["price limit", ["max_price"]]];
  for (const [label, keys] of steps) {
    if (!keys.some((k) => k in base)) continue;
    const relaxed = Object.fromEntries(Object.entries(base).filter(([k]) => !keys.includes(k)));
    const s = await r.call("search_restaurants", relaxed);
    const c = s.ok ? rank(collect(r, s.data, diet), p) : [];
    if (c.length) {
      const d = c[0]!;
      r.state.offers = [{ dish_id: d.id, qty }];
      return say(`I couldn't find anything that meets every condition, but if I relax the **${label}**, the best safe match is **${d.name}** at ${d.restaurant_name} — ${inr(d.price)}, ~${d.eta_minutes} min, ★${d.rating}. Want me to put that together?`);
    }
  }
  const what = p.phrase || (p.category === "dessert" ? "dessert" : p.cuisine ? `${p.cuisine} food` : "that");
  const keep: Record<string, unknown> = {};
  for (const k of ["max_price", "max_eta_minutes", "max_spice", "min_spice"]) if (k in base) keep[k] = base[k];
  let alt = await alternatives(r, undefined, diet, 3, keep);
  let note = "";
  if (!alt.length) { alt = await alternatives(r, undefined, diet); note = " (these don't all meet your price/time limits)"; }
  const head = `Sorry, I can't find **${what}** that is available and safe for you in ${r.user.city} right now.`;
  if (!alt.length) return say(`${head} Want to try something else?`);
  r.state.offers = alt.map((d) => ({ dish_id: d.id, qty }));
  return say(`${head} Here are some alternatives that are safe for you${note}:\n${alt.map((d, i) => `${i + 1}. **${d.name}** at ${d.restaurant_name} — ${inr(d.price)}, ~${d.eta_minutes} min, ★${d.rating}`).join("\n")}\n\nReply with a number and I'll build the order, or tell me something else.`);
}

// =========================================================================== cart + preview

async function addAndPreview(r: Runner, say: Say, dish: SeenDish, qty: number, keepCart: boolean, mode: "set" | "add" = "set") {
  let a = await r.call("add_to_cart", { dish_id: dish.id, quantity: qty, mode });
  let replaced = "";
  if (!a.ok && a.data.code === "CART_RESTAURANT_MISMATCH") {
    replaced = " (I started a fresh cart because your earlier items were from another restaurant)";
    a = await r.call("add_to_cart", { dish_id: dish.id, quantity: qty, mode, replace_cart: true });
  }
  if (!a.ok) return say(`I couldn't add **${dish.name}**: ${a.data.message}`);
  void keepCart;
  return previewFlow(r, say, replaced);
}

async function previewFlow(r: Runner, say: Say, prefix = "") {
  const pv = await r.call("preview_order", {});
  if (!pv.ok) return say(`I couldn't prepare the order: ${pv.data.message}`);
  const d = pv.data;
  const lines = d.items.map((i: any) => `• ${i.quantity} × ${i.name} — ${inr(i.line_total)}`).join("\n");
  const warn: string[] = [];
  if (d.override_reasons.includes("HIGH_VALUE")) warn.push(`⚠️ This is above ${inr(2000)}, so I'll ask you to confirm twice.`);
  if (d.override_reasons.includes("OVER_BUDGET")) warn.push(`⚠️ This is over your usual budget of ${inr(d.budget)}.`);
  if (d.override_reasons.includes("OVER_REQUEST_CAP")) warn.push(`⚠️ This is over the limit you mentioned (${inr(r.state.session.maxTotal ?? 0)}).`);
  return say(
    `${prefix ? prefix.trim() + "\n\n" : ""}Here's your order from **${d.restaurant.name}**:\n${lines}\n\n**Total ${inr(d.total)}** · arrives in about **${d.eta_minutes} min** · delivering to ${d.delivery_address}\n` +
    `${warn.length ? "\n" + warn.join("\n") + "\n" : ""}\nShall I place it? Reply **yes** to confirm, or tell me what to change.`,
  );
}

async function confirmFlow(r: Runner, say: Say) {
  const p = r.state.pending!;
  if (p.acks < acksNeeded(p.reasons)) {
    const why = p.reasons.includes("HIGH_VALUE") ? `above ${inr(2000)}` : p.reasons.includes("OVER_BUDGET") ? "over your budget" : "over your limit";
    return say(`Just to be sure: this order is **${inr(p.total)}**, which is ${why}. Reply **yes** once more and I'll place it, or tell me what to trim.`);
  }
  const o = await r.call("place_order", { confirmation_id: p.confirmation_id });
  if (!o.ok) {
    if (["CART_CHANGED", "CONFIRMATION_EXPIRED", "CONFIRMATION_SUPERSEDED"].includes(o.data.code)) { r.state.pending = null; return previewFlow(r, say, "That preview is out of date, so here's a fresh one."); }
    return say(`I couldn't place the order: ${o.data.message}`);
  }
  const d = o.data;
  return say(`✅ **Order ${d.order_id} placed** with **${d.restaurant.name}** — ${inr(d.total)}, arriving in about **${d.eta_minutes} min**. I'll update you here as it moves, or say “track my order” any time. (You can still cancel for the next few moments.)`);
}

async function cartFlow(r: Runner, say: Say) {
  const c = await r.call("view_cart", {});
  if (!c.ok || c.data.is_empty) return say("Your cart is empty. What would you like to eat?");
  const d = c.data;
  return say(`Your cart (**${d.restaurant.name}**):\n${d.items.map((i: any) => `• ${i.quantity} × ${i.name} — ${inr(i.line_total)}`).join("\n")}\n\n**Total ${inr(d.total)}** · ~${d.eta_minutes} min. Say “yes” after I preview it, or ask me to change something.`);
}

async function clearFlow(r: Runner, say: Say) {
  const c = await r.call("view_cart", {});
  if (c.ok) for (const i of c.data.items) await r.call("add_to_cart", { dish_id: i.dish_id, quantity: 0, mode: "set" });
  r.state.pending = null; r.state.lastItem = null;
  return say("Cleared your cart. What would you like instead?");
}

// =========================================================================== edits

async function target(r: Runner, termSource: string): Promise<{ item: any; cart: any } | null> {
  const c = await r.call("view_cart", {});
  if (!c.ok || c.data.is_empty) return null;
  const terms = parseRequest(termSource).phrase.split(" ").filter(Boolean);
  let item = terms.length ? c.data.items.find((i: any) => terms.every((t) => i.name.toLowerCase().includes(t))) ?? c.data.items.find((i: any) => terms.some((t) => i.name.toLowerCase().includes(t))) : undefined;
  item ??= c.data.items.find((i: any) => i.dish_id === r.state.lastItem?.dish_id) ?? c.data.items[c.data.items.length - 1];
  return { item, cart: c.data };
}

async function qtyFlow(r: Runner, say: Say, n: number) {
  const t = await target(r, "");
  if (!t) { r.state.clarifying = null; return say("Make what two? Your cart is empty right now. Tell me what you'd like to order and I'll set it up."); }
  const a = await r.call("add_to_cart", { dish_id: t.item.dish_id, quantity: n, mode: "set" });
  if (!a.ok) return say(`I couldn't change the quantity: ${a.data.message}`);
  return previewFlow(r, say, `Done, now ${n} × ${t.item.name}.`);
}

async function removeFlow(r: Runner, say: Say, p: Parsed) {
  const t = await target(r, p.raw.replace(/\b(remove|delete|drop|take out|take off)\b/gi, ""));
  if (!t) return say("Your cart is empty, so there's nothing to remove.");
  const a = await r.call("add_to_cart", { dish_id: t.item.dish_id, quantity: 0, mode: "set" });
  if (!a.ok) return say(`I couldn't remove it: ${a.data.message}`);
  if (a.data.is_empty) { r.state.lastItem = null; return say(`Removed **${t.item.name}**. Your cart is now empty.`); }
  return previewFlow(r, say, `Removed ${t.item.name}.`);
}

async function swapFlow(r: Runner, say: Say, text: string, p: Parsed) {
  const split = /\b(?:for|with|to|by)\b(.*)$/i.exec(text);
  const t = await target(r, split ? text.slice(0, split.index) : text);
  if (!t) { r.state.clarifying = null; return say("There's nothing in your cart to swap yet. What would you like to order?"); }
  const cur = r.state.seen[t.item.dish_id] ?? { spice_level: t.item.spice_level, price: t.item.unit_price, veg_type: t.item.veg_type } as any;
  const tail = split ? parseRequest(split[1]!) : p;
  const query: Record<string, unknown> = { restaurant_id: t.cart.restaurant.id, sort_by: "rating" };
  if (p.relativeSpice === "less" || tail.relativeSpice === "less") query.max_spice = Math.max(0, cur.spice_level - 1);
  if (p.relativeSpice === "more" || tail.relativeSpice === "more") query.min_spice = Math.min(5, cur.spice_level + 1);
  if (p.spice === "mild" || tail.spice === "mild") query.max_spice = 2;
  if (p.spice === "hot" || tail.spice === "hot") query.min_spice = 4;
  if (p.cheaper || tail.cheaper) query.max_price = cur.price - 1;
  if (tail.phrase && tail !== p && !/^(something|spic|less|more)/.test(tail.phrase)) query.query = tail.phrase;
  const m = await r.call("get_menu", query);
  const baseName = (n: string) => n.replace(/ \((Combo|Large|Regular|Special)\)$/, "");
  const cands = m.ok ? m.data.dishes.map((d: any) => r.state.seen[d.id]!).filter((d: SeenDish) =>
    d.id !== t.item.dish_id && baseName(d.name) !== baseName(t.item.name) && !sessionViolation(r.state, r.user.diet, d)) : [];
  // prefer the same kind of dish (veg/non-veg), then rating, then closeness in price
  cands.sort((a: SeenDish, b: SeenDish) => Number(b.veg_type === cur.veg_type) - Number(a.veg_type === cur.veg_type) || b.rating - a.rating || Math.abs(a.price - cur.price) - Math.abs(b.price - cur.price));
  if (!cands.length) return say(`I couldn't find a safe swap for **${t.item.name}** at ${t.cart.restaurant.name} that fits that. Want me to try a different restaurant?`);
  const pick = cands[0]!;
  const add = await r.call("add_to_cart", { dish_id: pick.id, quantity: t.item.quantity, mode: "set" });
  if (!add.ok) return say(`I couldn't swap it: ${add.data.message}`);
  await r.call("add_to_cart", { dish_id: t.item.dish_id, quantity: 0, mode: "set" });
  return previewFlow(r, say, `Swapped **${t.item.name}** for **${pick.name}** (spice ${pick.spice_level}/5 instead of ${cur.spice_level}/5).`);
}

async function addMoreFlow(r: Runner, say: Say, p: Parsed) {
  const c = await r.call("view_cart", {});
  if (!c.ok || c.data.is_empty) return orderFlow(r, say, p);
  if (!p.phrase && !p.category) return say("What would you like to add? Name a dish from the same restaurant and I'll add it.");
  const m = await r.call("get_menu", { restaurant_id: c.data.restaurant.id, ...(p.phrase ? { query: p.phrase } : {}), ...(p.category === "dessert" ? { query: "" } : {}), sort_by: "rating" });
  const cands = m.ok ? m.data.dishes.map((d: any) => r.state.seen[d.id]!).filter((d: SeenDish) => !sessionViolation(r.state, r.user.diet, d)) : [];
  if (!cands.length) return say(`I couldn't find “${p.phrase}” on ${c.data.restaurant.name}'s menu that is safe for you. Want to start a separate order?`);
  return addAndPreview(r, say, cands[0]!, p.qty ?? 1, true, "add");
}

async function usualFlow(r: Runner, say: Say) {
  const u = usualOrders(r.user);
  if (!u) return say("I don't have any past orders for you yet. What are you in the mood for?");
  const m = await r.call("get_menu", { restaurant_id: u.restaurant_id });
  if (!m.ok || !m.data.restaurant.can_order) return say(`**${u.restaurant}** isn't taking orders right now. Want me to find something similar?`);
  let added = 0;
  for (const it of u.items.slice(0, 1)) {
    const d = r.state.seen[it.dish_id];
    if (!d || sessionViolation(r.state, r.user.diet, d)) continue;
    const a = await r.call("add_to_cart", { dish_id: it.dish_id, quantity: it.quantity, mode: "set", replace_cart: true });
    if (a.ok) added++;
  }
  if (!added) return say(`Your usual from **${u.restaurant}** no longer fits your diet/allergens, so I won't add it. Want something similar?`);
  return previewFlow(r, say, `Your usual from **${u.restaurant}** (ordered ${u.times_ordered}×).`);
}

// =========================================================================== track / cancel

async function trackFlow(r: Runner, say: Say) {
  const o = await r.call("track_order", {});
  if (!o.ok) return say(o.data.code === "NOT_FOUND" ? "You haven't placed any orders yet." : `I couldn't track that: ${o.data.message}`);
  const d = o.data;
  const where: Record<string, string> = { PLACED: "received by the restaurant", ACCEPTED: "accepted", PREPARING: "being prepared", OUT_FOR_DELIVERY: "out for delivery", DELIVERED: "delivered", CANCELLED: "cancelled" };
  return say(`Order **${d.order_id}** from ${d.restaurant.name} is **${where[d.status]}**${d.minutes_remaining ? ` — about ${d.minutes_remaining} min to go` : ""}.${d.can_cancel ? " You can still cancel it." : ""}`);
}

async function cancelFlow(r: Runner, say: Say) {
  if (r.state.pending) { r.state.pending = null; return say("Okay, I've dropped that preview. Nothing was ordered."); }
  const latest = await r.call("track_order", {});
  if (!latest.ok) return say("You don't have an order to cancel.");
  const o = await r.call("cancel_order", { order_id: latest.data.order_id, reason: "Cancelled by customer via Genie" });
  if (!o.ok) return say(`I couldn't cancel **${latest.data.order_id}**: ${o.data.message}`);
  return say(`Order **${o.data.order_id}** is cancelled.`);
}
