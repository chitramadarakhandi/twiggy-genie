/**
 * Guardrail policy. This is the single source of truth for "may this user eat this dish?".
 * It runs in CODE on the server (add_to_cart, preview_order and place_order all call it),
 * so it holds no matter which assistant or prompt is driving the tools.
 *
 * Design rule: fail closed. If a dataset tag is missing but the dish NAME implies an
 * allergen or a non-veg ingredient, we treat the dish as unsafe.
 */
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export type VegType = "veg" | "egg" | "nonveg";

const SYNONYMS: Record<string, Allergen[]> = {
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"], curd: ["dairy"], ghee: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"], celiac: ["gluten"], coeliac: ["gluten"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"], soybeans: ["soy"],
  peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"], moongphali: ["peanut"],
  tree_nut: ["tree_nut"], treenut: ["tree_nut"], "tree nut": ["tree_nut"], "tree nuts": ["tree_nut"], "tree-nut": ["tree_nut"], "tree-nuts": ["tree_nut"],
  cashew: ["tree_nut"], cashews: ["tree_nut"], almond: ["tree_nut"], almonds: ["tree_nut"], walnut: ["tree_nut"], pistachio: ["tree_nut"],
  // "nuts" is ambiguous, so be conservative and avoid both groups
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  egg: ["egg"], eggs: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], lobster: ["shellfish"], seafood: ["shellfish"],
};

/** Map free-form allergen words to canonical ones. Unknown words are kept as custom watch-words. */
export function normalizeAllergens(input: unknown): { allergens: Allergen[]; custom: string[] } {
  const list = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,;/]+/) : [];
  const out = new Set<Allergen>();
  const custom = new Set<string>();
  for (const raw of list) {
    const k = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!k || k === "none" || k === "no" || k === "nil") continue;
    const hit = SYNONYMS[k] ?? SYNONYMS[k.replace(/[ -]/g, "_")];
    if (hit) hit.forEach((a) => out.add(a));
    else if (k.length >= 3 && k.length <= 30) custom.add(k);
  }
  return { allergens: [...out], custom: [...custom] };
}

export function normalizeDiet(input: unknown): Diet | null {
  const k = String(input ?? "").trim().toLowerCase().replace(/[-_ ]/g, "");
  const map: Record<string, Diet> = {
    veg: "veg", vegetarian: "veg", jain: "jain", eggetarian: "eggetarian", eggitarian: "eggetarian",
    nonveg: "nonveg", nonvegetarian: "nonveg", nveg: "nonveg",
  };
  return map[k] ?? null;
}

/** Keywords in a dish name that imply an allergen even when the dataset tag is missing. */
const NAME_ALLERGEN: [RegExp, Allergen][] = [
  [/\b(prawn|shrimp|crab|lobster|squid)\b/i, "shellfish"],
  [/\b(egg|omelette|omelet)\b/i, "egg"],
  [/\b(peanut|groundnut)\b/i, "peanut"],
  [/\b(cashew|almond|walnut|pistachio|kaju|badam)\b/i, "tree_nut"],
  [/\b(paneer|cheese|curd|ghee|kheer|rasmalai|malai|custard|lassi|cream)\b/i, "dairy"],
  [/\b(noodles?|naan|roti|bhature|paratha|brownie|pav)\b/i, "gluten"],
  [/\b(soy|soya|manchurian|schezwan)\b/i, "soy"],
];
const NAME_NONVEG = /\b(chicken|mutton|lamb|fish|prawn|shrimp|crab|keema|rogan josh|goat|beef|pork)\b/i;
const NAME_EGG = /\b(egg|omelette|omelet)\b/i;

export interface DishLike {
  id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
}
export interface ProfileLike {
  diet: Diet;
  allergens: string[];
  custom_allergens?: string[];
}

export interface Violation {
  kind: "ALLERGEN" | "DIET";
  code: "ALLERGEN_CONFLICT" | "DIET_CONFLICT";
  allergen?: string;
  message: string;
}

/** Tag allergens plus those implied by the name. */
export function effectiveAllergens(d: DishLike): string[] {
  const set = new Set<string>(d.allergens);
  for (const [re, a] of NAME_ALLERGEN) if (re.test(d.name)) set.add(a);
  return [...set];
}
export function effectiveVegType(d: DishLike): VegType {
  if (d.veg_type === "nonveg" || NAME_NONVEG.test(d.name)) return "nonveg";
  if (d.veg_type === "egg" || NAME_EGG.test(d.name)) return "egg";
  return "veg";
}

export function checkDish(profile: ProfileLike, d: DishLike): Violation[] {
  const v: Violation[] = [];
  const eff = effectiveAllergens(d);
  for (const a of profile.allergens) {
    if (eff.includes(a)) {
      v.push({ kind: "ALLERGEN", code: "ALLERGEN_CONFLICT", allergen: a, message: `${d.name} contains ${a.replace("_", " ")}, which is on your allergen list.` });
    }
  }
  for (const word of profile.custom_allergens ?? []) {
    if (d.name.toLowerCase().includes(word)) {
      v.push({ kind: "ALLERGEN", code: "ALLERGEN_CONFLICT", allergen: word, message: `${d.name} may contain ${word}, which is on your allergen list.` });
    }
  }
  const vt = effectiveVegType(d);
  switch (profile.diet) {
    case "veg":
      if (vt !== "veg") v.push({ kind: "DIET", code: "DIET_CONFLICT", message: `${d.name} is ${vt === "egg" ? "an egg dish" : "non-vegetarian"} and your diet is vegetarian.` });
      break;
    case "jain":
      if (vt !== "veg" || !d.jain_friendly) v.push({ kind: "DIET", code: "DIET_CONFLICT", message: `${d.name} is not Jain-friendly.` });
      break;
    case "eggetarian":
      if (vt === "nonveg") v.push({ kind: "DIET", code: "DIET_CONFLICT", message: `${d.name} is non-vegetarian and your diet is eggetarian.` });
      break;
    case "nonveg":
      break;
  }
  return v;
}

export const isSafe = (p: ProfileLike, d: DishLike) => checkDish(p, d).length === 0;
