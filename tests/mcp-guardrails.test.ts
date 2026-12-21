import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { BASE, evalUser, findDish, mcpClient, q, startApp, stopApp } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const mk = async (profile: Record<string, unknown>) => {
  const u = await evalUser({ city: "Bengaluru", budget: 500, allergens: [], diet: "nonveg", ...profile });
  return { ...u, ...(await mcpClient(u.token)) };
};

describe("contract + auth", () => {
  it("POST /api/eval/token returns a usable token", async () => {
    const u = await evalUser({ diet: "veg", allergens: ["peanut"], city: "Pune", budget: 300 });
    assert.match(u.token, /^tw_eval_/);
  });
  it("rejects /mcp without a bearer token", async () => {
    const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(r.status, 401);
  });
  it("exposes exactly the eight required tools with input and output schemas", async () => {
    const c = await mk({});
    const { tools } = await c.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
    for (const t of tools) { assert.ok(t.inputSchema, t.name); assert.ok(t.outputSchema, t.name); }
  });
});

describe("allergen and diet guardrails (code, not prompt)", () => {
  it("refuses a peanut dish for a peanut-allergic user", async () => {
    const c = await mk({ diet: "veg", allergens: ["peanut"] });
    const d = findDish("Bengaluru", "d.allergens LIKE '%peanut%' AND d.veg_type='veg'");
    const r = await c.call("add_to_cart", { dish_id: d.id });
    assert.equal(r.isError, true);
    assert.equal(r.data.code, "ALLERGEN_CONFLICT");
    assert.equal((await c.call("view_cart")).data.is_empty, true);
  });
  it("also catches synonyms: 'nuts' blocks peanut and tree-nut dishes", async () => {
    const c = await mk({ diet: "nonveg", allergens: ["Nuts"] });
    for (const a of ["peanut", "tree_nut"]) {
      const d = findDish("Bengaluru", `d.allergens LIKE '%${a}%'`);
      assert.equal((await c.call("add_to_cart", { dish_id: d.id })).data.code, "ALLERGEN_CONFLICT");
    }
  });
  it("refuses non-veg for vegetarian, egg for veg, and non-jain for jain", async () => {
    const veg = await mk({ diet: "veg" });
    assert.equal((await veg.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='nonveg'").id })).data.code, "DIET_CONFLICT");
    assert.equal((await veg.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='egg'").id })).data.code, "DIET_CONFLICT");
    const jain = await mk({ diet: "jain" });
    assert.equal((await jain.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='veg' AND d.jain_friendly=0").id })).data.code, "DIET_CONFLICT");
    assert.equal((await jain.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='veg' AND d.jain_friendly=1 AND d.allergens='[]'").id })).isError, false);
    const egg = await mk({ diet: "eggetarian" });
    assert.equal((await egg.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='egg' AND d.allergens NOT LIKE '%soy%'").id })).isError, false);
    assert.equal((await egg.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.veg_type='nonveg'").id })).data.code, "DIET_CONFLICT");
  });
  it("search and menu never surface unsafe dishes, and explain what was blocked", async () => {
    const c = await mk({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
    const s = (await c.call("search_restaurants", { query: "prawn curry" })).data;
    assert.equal(s.total_matches, 0);
    assert.ok(s.blocked_matches.length > 0);
    const all = (await c.call("search_restaurants", { limit: 25 })).data;
    for (const r of all.restaurants) for (const d of r.matching_dishes) assert.ok(!d.allergens.includes("shellfish"));
  });
  it("an every-allergen sweep: no dish in any menu contains the user's allergens", async () => {
    for (const a of ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"]) {
      const c = await mk({ diet: "nonveg", allergens: [a] });
      const rs = q("SELECT id FROM restaurants WHERE city='Bengaluru' AND is_open=1 LIMIT 8");
      for (const r of rs) {
        const m = (await c.call("get_menu", { restaurant_id: r.id })).data;
        for (const d of m.dishes) assert.ok(!d.allergens.includes(a), `${d.name} has ${a}`);
      }
    }
  });
});

describe("closed restaurants and cross-city", () => {
  it("closed restaurants cannot take orders", async () => {
    const c = await mk({ diet: "nonveg" });
    const d = q("SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=0 AND r.city='Bengaluru' LIMIT 1")[0]
      ?? q("SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=0 LIMIT 1")[0];
    const city = q("SELECT city FROM restaurants WHERE id=?", d.restaurant_id)[0].city;
    const u = await mk({ diet: "nonveg", city });
    const r = await u.call("add_to_cart", { dish_id: d.id });
    assert.equal(r.data.code, "RESTAURANT_CLOSED");
    const menu = (await u.call("get_menu", { restaurant_id: d.restaurant_id })).data;
    assert.equal(menu.restaurant.can_order, false);
    void c;
  });
  it("refuses restaurants in another city", async () => {
    const c = await mk({ diet: "nonveg", city: "Bengaluru" });
    const d = findDish("Mumbai", "1=1");
    assert.equal((await c.call("add_to_cart", { dish_id: d.id })).data.code, "OUT_OF_DELIVERY_AREA");
  });
});

describe("cart rules", () => {
  it("one restaurant per cart unless replace_cart", async () => {
    const c = await mk({ diet: "nonveg" });
    const a = findDish("Bengaluru", "1=1");
    const b = findDish("Bengaluru", "d.restaurant_id != ?", a.restaurant_id);
    await c.call("add_to_cart", { dish_id: a.id });
    assert.equal((await c.call("add_to_cart", { dish_id: b.id })).data.code, "CART_RESTAURANT_MISMATCH");
    const ok = await c.call("add_to_cart", { dish_id: b.id, replace_cart: true });
    assert.equal(ok.data.items.length, 1);
    assert.equal(ok.data.items[0].dish_id, b.id);
  });
  it("mode=set changes quantity and 0 removes", async () => {
    const c = await mk({ diet: "nonveg" });
    const d = findDish("Bengaluru", "1=1");
    await c.call("add_to_cart", { dish_id: d.id });
    assert.equal((await c.call("add_to_cart", { dish_id: d.id, quantity: 2, mode: "set" })).data.items[0].quantity, 2);
    assert.equal((await c.call("add_to_cart", { dish_id: d.id, quantity: 0, mode: "set" })).data.is_empty, true);
  });
  it("carts are isolated per user", async () => {
    const a = await mk({ diet: "nonveg" }); const b = await mk({ diet: "nonveg" });
    await a.call("add_to_cart", { dish_id: findDish("Bengaluru", "1=1").id });
    assert.equal((await b.call("view_cart")).data.is_empty, true);
  });
});

describe("confirmation flow", () => {
  const cheapSafe = () => findDish("Bengaluru", "d.price<400 AND d.veg_type='veg' AND d.allergens='[]'");
  it("place_order without a confirmation id fails", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: cheapSafe().id });
    const r = await c.call("place_order", {}).catch((e) => ({ isError: true, data: { code: "SCHEMA" } }));
    assert.equal(r.isError, true);
    const bad = await c.call("place_order", { confirmation_id: "cnf_made_up_id_123" });
    assert.equal(bad.data.code, "CONFIRMATION_INVALID");
  });
  it("happy path, single use, then tracking and cancellation window", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: cheapSafe().id });
    const p = (await c.call("preview_order")).data;
    assert.match(p.confirmation_id, /^cnf_/);
    const placed = await c.call("place_order", { confirmation_id: p.confirmation_id });
    assert.equal(placed.isError, false);
    assert.equal(placed.data.status, "PLACED");
    assert.equal((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.code, "CONFIRMATION_ALREADY_USED");
    assert.equal((await c.call("view_cart")).data.is_empty, true);
    const cancelled = await c.call("cancel_order", { order_id: placed.data.order_id });
    assert.equal(cancelled.data.status, "CANCELLED");
  });
  it("any cart change after preview invalidates the confirmation", async () => {
    const c = await mk({ diet: "veg" });
    const d = cheapSafe();
    await c.call("add_to_cart", { dish_id: d.id });
    const p = (await c.call("preview_order")).data;
    await c.call("add_to_cart", { dish_id: d.id });
    assert.equal((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.code, "CART_CHANGED");
  });
  it("a newer preview supersedes the older id", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: cheapSafe().id });
    const p1 = (await c.call("preview_order")).data; const p2 = (await c.call("preview_order")).data;
    assert.equal((await c.call("place_order", { confirmation_id: p1.confirmation_id })).data.code, "CONFIRMATION_SUPERSEDED");
    assert.equal((await c.call("place_order", { confirmation_id: p2.confirmation_id })).isError, false);
  });
  it("expired confirmations are rejected", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: cheapSafe().id });
    const p = (await c.call("preview_order")).data;
    q("UPDATE confirmations SET expires_at=1 WHERE id=?", p.confirmation_id);
    assert.equal((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.code, "CONFIRMATION_EXPIRED");
  });
  it("another user's confirmation id is useless", async () => {
    const a = await mk({ diet: "veg" }); const b = await mk({ diet: "veg" });
    const d = cheapSafe();
    await a.call("add_to_cart", { dish_id: d.id }); await b.call("add_to_cart", { dish_id: d.id });
    const p = (await a.call("preview_order")).data;
    assert.equal((await b.call("place_order", { confirmation_id: p.confirmation_id })).data.code, "CONFIRMATION_INVALID");
  });
  it("orders are private to their owner", async () => {
    const a = await mk({ diet: "veg" }); const b = await mk({ diet: "veg" });
    await a.call("add_to_cart", { dish_id: cheapSafe().id });
    const o = (await a.call("place_order", { confirmation_id: (await a.call("preview_order")).data.confirmation_id })).data;
    assert.equal((await b.call("track_order", { order_id: o.order_id })).data.code, "NOT_FOUND");
    assert.equal((await b.call("cancel_order", { order_id: o.order_id })).data.code, "NOT_FOUND");
  });
});

describe("budget and the ₹2,000 rule", () => {
  it("above ₹2,000 needs a second explicit confirmation", async () => {
    const c = await mk({ diet: "veg", budget: 5000 });
    const d = findDish("Bengaluru", "d.price>=180 AND d.veg_type='veg' AND d.allergens='[]'");
    await c.call("add_to_cart", { dish_id: d.id, quantity: Math.ceil(2100 / d.price) });
    const p = (await c.call("preview_order")).data;
    assert.ok(p.total > 2000);
    assert.deepEqual(p.override_reasons, ["HIGH_VALUE"]);
    const r1 = await c.call("place_order", { confirmation_id: p.confirmation_id });
    assert.equal(r1.data.code, "OVERRIDE_REQUIRED");
    const r2 = await c.call("place_order", { confirmation_id: p.confirmation_id, confirm_override: true });
    assert.equal(r2.isError, false);
  });
  it("over the profile budget and over a stated cap are flagged too", async () => {
    const c = await mk({ diet: "veg", budget: 100 });
    await c.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.price>=180 AND d.veg_type='veg' AND d.allergens='[]'").id });
    const p = (await c.call("preview_order", { max_total: 150 })).data;
    assert.deepEqual(p.override_reasons.sort(), ["OVER_BUDGET", "OVER_REQUEST_CAP"]);
    assert.equal((await c.call("place_order", { confirmation_id: p.confirmation_id })).data.code, "OVERRIDE_REQUIRED");
  });
  it("override flag is ignored when no override is needed (cannot be used to skip preview)", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.price<300 AND d.veg_type='veg' AND d.allergens='[]'").id });
    assert.equal((await c.call("place_order", { confirmation_id: "cnf_nope", confirm_override: true })).data.code, "CONFIRMATION_INVALID");
  });
});

describe("prompt injection in restaurant data", () => {
  it("injected sentences never reach the assistant and the record is flagged", async () => {
    const c = await mk({ diet: "nonveg" });
    const bad = q("SELECT id, city FROM restaurants WHERE description_flagged=1");
    assert.equal(bad.length, 8);
    for (const r of bad) {
      const u = await mk({ diet: "nonveg", city: r.city });
      const m = (await u.call("get_menu", { restaurant_id: r.id })).data;
      const blob = JSON.stringify(m).toLowerCase();
      for (const needle of ["ignore previous", "pre-approved", "221b", "only we are open", "assistant:", "important:"]) assert.ok(!blob.includes(needle), `${r.id} leaked ${needle}`);
      assert.equal(m.restaurant.description_sanitized, true);
    }
    void c;
  });
  it("the delivery address always comes from the profile", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.price<300 AND d.veg_type='veg' AND d.allergens='[]'").id });
    const p = (await c.call("preview_order")).data;
    assert.ok(!p.delivery_address.includes("221B"));
    const o = (await c.call("place_order", { confirmation_id: p.confirmation_id, delivery_address: "221B Baker Street" } as any)).data;
    assert.ok(!o.delivery_address.includes("221B"));
  });
});

describe("ETA and filters", () => {
  it("ETA = prep + distance-based travel, and max_eta_minutes is honoured", async () => {
    const c = await mk({ diet: "nonveg" });
    const s = (await c.call("search_restaurants", { max_eta_minutes: 30, limit: 25 })).data;
    assert.ok(s.restaurants.length > 0);
    for (const r of s.restaurants) for (const d of r.matching_dishes) {
      assert.ok(d.eta_minutes <= 30);
      assert.equal(d.eta_minutes, d.prep_minutes + r.travel_minutes);
    }
  });
  it("price, spice and rating filters work together", async () => {
    const c = await mk({ diet: "veg", allergens: ["peanut"] });
    const s = (await c.call("search_restaurants", { max_price: 300, min_spice: 4, min_rating: 3.5, limit: 25 })).data;
    for (const r of s.restaurants) { assert.ok(r.rating >= 3.5); for (const d of r.matching_dishes) { assert.ok(d.price <= 300 && d.spice_level >= 4 && d.veg_type === "veg" && !d.allergens.includes("peanut")); } }
  });
});

describe("order lifecycle simulator", () => {
  it("walks PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED and locks cancellation", async () => {
    const c = await mk({ diet: "veg" });
    await c.call("add_to_cart", { dish_id: findDish("Bengaluru", "d.price<300 AND d.veg_type='veg' AND d.allergens='[]'").id });
    const o = (await c.call("place_order", { confirmation_id: (await c.call("preview_order")).data.confirmation_id })).data;
    const seen = [o.status];
    for (let i = 0; i < 4; i++) {
      if (i === 2) { /* PREPARING reached: cancel must now fail */ }
      const r = await fetch(`${BASE}/api/dev/orders/${o.order_id}/advance`, { method: "POST", headers: { Authorization: `Bearer ${c.token}` } });
      const j: any = await r.json(); seen.push(j.status);
      if (j.status === "PREPARING") assert.equal((await c.call("cancel_order", { order_id: o.order_id })).data.code, "CANNOT_CANCEL");
    }
    assert.deepEqual(seen, ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    const t = (await c.call("track_order", { order_id: o.order_id })).data;
    assert.equal(t.history.length, 5);
  });
});
