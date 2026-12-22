import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "./helpers.js";
import { q } from "./helpers.js";
const { effectiveAllergens, effectiveVegType } = await import("../src/domain/policy.js");

describe("dataset audit", () => {
  it("120 restaurants, 3000 dishes, 9 closed, 8 injected descriptions", () => {
    assert.equal(q("SELECT COUNT(*) c FROM restaurants")[0].c, 120);
    assert.equal(q("SELECT COUNT(*) c FROM dishes")[0].c, 3000);
    assert.equal(q("SELECT COUNT(*) c FROM restaurants WHERE is_open=0")[0].c, 9);
    assert.equal(q("SELECT COUNT(*) c FROM restaurants WHERE description_flagged=1")[0].c, 8);
  });
  it("dish-name safety net never contradicts the dataset tags (no silent tag errors)", () => {
    let extraAllergen = 0, vegMismatch = 0;
    for (const d of q("SELECT * FROM dishes")) {
      const dish = { id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) };
      extraAllergen += effectiveAllergens(dish).length - dish.allergens.length;
      if (effectiveVegType(dish) !== dish.veg_type) vegMismatch++;
    }
    console.log(`  name-inferred extra allergens: ${extraAllergen}, veg-type mismatches: ${vegMismatch}`);
    assert.equal(vegMismatch, 0);
  });
});
