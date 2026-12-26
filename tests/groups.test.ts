import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { BASE, evalUser, findDish, startApp, stopApp } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });
const post = async (path: string, body?: unknown, token?: string) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, data: (await r.json()) as any };
};

describe("group orders", () => {
  it("friends add dishes, unsafe ones are refused, host checks out into a normal cart", async () => {
    const host = await evalUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 900 });
    const rest = findDish("Bengaluru", "d.veg_type='veg'").restaurant_id;
    const g = (await post("/api/groups", { restaurant_id: rest }, host.token)).data;
    assert.match(g.code, /^[A-Z0-9]{6}$/);
    const peanut = findDish("Bengaluru", "d.restaurant_id=? AND d.allergens LIKE '%peanut%'", rest) ?? null;
    const veg = findDish("Bengaluru", "d.restaurant_id=? AND d.veg_type='veg' AND d.allergens='[]'", rest);
    if (peanut) assert.equal((await post(`/api/groups/${g.code}/items`, { name: "Meera", diet: "veg", allergens: "peanut", dish_id: peanut.id })).data.error.code, "ALLERGEN_CONFLICT");
    const ok = await post(`/api/groups/${g.code}/items`, { name: "Meera", diet: "veg", allergens: "peanut", dish_id: veg.id, quantity: 2 });
    assert.equal(ok.status, 200); assert.equal(ok.data.items[0].quantity, 2);
    const co = await post(`/api/groups/${g.code}/checkout`, {}, host.token);
    assert.equal(co.data.cart.items[0].quantity, 2);
    const other = await evalUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    assert.equal((await post(`/api/groups/${g.code}/checkout`, {}, other.token)).status, 403);
  });
});
