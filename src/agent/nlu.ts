/**
 * Small, deterministic language understanding used by (a) the rules planner and (b) the code-level
 * guards that run even in LLM mode (confirmation detection, cap extraction, allergy statements).
 * Understands English plus common Hinglish ("haan", "nahi", "kar do").
 */
import { Diet, normalizeAllergens, normalizeDiet } from "../domain/policy.js";

const norm = (t: string) => t.toLowerCase().replace(/[’']/g, "'").replace(/[^\p{L}\p{N}₹'\s.,-]/gu, " ").replace(/\s+/g, " ").trim();

const YES = /^(yes|yes please|yep|yeah|yup|ya|yaa|y|ok|okay|ok go ahead|okay go ahead|sure|sure thing|confirm|confirmed|yes confirm|yes confirmed|i confirm|go ahead|go for it|place it|place the order|place order|order it|do it|proceed|please proceed|looks good|that works|perfect|sounds good|done|yes go ahead|yes place it|yes place the order|yes order it|haan|haa|han|ha|haan kar do|haan karo|kar do|karo|kar de|theek hai|thik hai|bilkul|pakka|yes pakka|ji haan|ji)$/;
const NO = /^(no|nope|nah|n|cancel|stop|don'?t|do not|not now|wait|hold on|hold up|never mind|nevermind|nahi|nahin|mat karo|ruko|ruk jao|rehne do)\b/;
const SPLITTER = /\b(but|however|except|instead|also|and then|make it|change|swap|replace|add|remove|without|with|less|more|only)\b/;

/** "yes" in the strict sense. Anything that edits the order is NOT a plain yes. */
export function isAffirmative(text: string): boolean {
  const t = norm(text).replace(/[.,!]+$/g, "").replace(/\s*[,.]\s*/g, " ").trim();
  if (!t || t.split(" ").length > 6) return false;
  if (SPLITTER.test(t)) return false;
  return YES.test(t);
}
export function isNegative(text: string): boolean {
  const t = norm(text);
  return NO.test(t) && !/\bcancel (my |the )?order\b/.test(t) ? true : /^(no|nope|nah|nahi|cancel|stop)$/.test(t);
}

const WORD_NUM: Record<string, number> = { a: 1, an: 1, one: 1, ek: 1, two: 2, do: 2, couple: 2, three: 3, teen: 3, four: 4, char: 4, five: 5, paanch: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12 };

export interface Parsed {
  raw: string;
  qty?: number;
  maxMoney?: number;
  maxEta?: number;
  spice?: "hot" | "mild";
  relativeSpice?: "less" | "more";
  cheaper?: boolean;
  cuisine?: string;
  category?: "dessert" | "light" | "snack" | "meal";
  phrase: string;
  restaurantRef?: string;
  diet?: Diet;
  excludeAllergens: string[];
  allergyStatement: boolean;
  recommend: boolean;
  wantsVeg: boolean;
}

const CUISINES: [RegExp, string][] = [
  [/\b(south indian|dosa|idli|vada)\b/, "South Indian"], [/\bchinese\b/, "Chinese"], [/\b(street food|chaat)\b/, "Street Food"],
  [/\b(north indian|punjabi)\b/, "North Indian"], [/\bseafood\b/, "Seafood"], [/\bbiryani\b/, "Biryani"],
];
const FILLER = new Set(("a an the some any please pls me my i we you want would like get order give need have make bring send for of from to with without and or in on at is am are be it them this that "
  + "something someone anything whatever whichever recommend recommends recommended recommendation they you'd i'd i'm i am hungry food foods dish dishes meal lunch dinner breakfast snack today now tonight "
  + "under below within less than max maximum upto up budget rs rupees rupee inr arrives arrive arriving delivered delivery deliver minutes minute mins min hour hours quick fast soon "
  + "spicy hot mild vegetarian veg non nonveg jain eggetarian vegan free allergic allergy no not dont don't cheap cheaper expensive light healthy nice good best tasty yummy delicious "
  + "office people persons person guests friends family everyone each total office team kids kid us our two three four five six seven eight nine ten couple dozen "
  + "can could will shall also too as well extra more another one ek do "
  + "chahiye chahie chahiyen mujhe muje mereko bhej bhejo mangao mangwao dena de dijiye dedo karo kardo yaar bhai na ka ki ko se mein me hai hain wala wali").split(" "));

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && /(ches|shes|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function parseRequest(text: string): Parsed {
  const t = norm(text);
  const out: Parsed = { raw: text, phrase: "", excludeAllergens: [], allergyStatement: false, recommend: false, wantsVeg: false };

  // --- time first so "30 minutes" is not mistaken for money
  let rest = t;
  const eta = /(?:in|within|under|below|less than|max(?:imum)?|upto|up to|by)\s+(\d{1,3})\s*(?:mins?|minutes?)\b|(\d{1,3})\s*(?:mins?|minutes?)\s*(?:or less|max|tops)?/.exec(rest);
  if (eta) { out.maxEta = Number(eta[1] ?? eta[2]); rest = rest.replace(eta[0], " "); }
  const money = /(?:under|below|within|less than|max(?:imum)?|upto|up to|budget(?: of| is)?|around|about|for|at most|not more than)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})\b(?!\s*(?:people|persons|guests))|(?:₹|rs\.?|inr)\s*(\d{2,5})|(\d{2,5})\s*(?:rs\b|rupees?|₹)/.exec(rest);
  if (money) { out.maxMoney = Number(money[1] ?? money[2] ?? money[3]); rest = rest.replace(money[0], " "); }

  // --- quantity
  const q1 = /\b(\d{1,2})\s*(?!(?:min|rs|rupee))[a-z]/.exec(rest);
  const q2 = /\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b/.exec(rest);
  const q3 = /\b(a couple of|couple of|a dozen|dozen)\b/.exec(rest);
  if (q2) out.qty = WORD_NUM[q2[1]!] ?? Number(q2[1]);
  else if (q3) out.qty = q3[1]!.includes("dozen") ? 12 : 2;
  else if (q1) out.qty = Number(q1[1]);
  else { const q4 = /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+[a-z]/.exec(rest); if (q4) out.qty = WORD_NUM[q4[1]!]; }
  if (out.qty !== undefined && (out.qty < 1 || out.qty > 50)) out.qty = undefined;

  // --- spice / price words
  if (/\b(less|lesser|lower|reduce)\b.*\b(spic|spice|hot)|\b(milder|not so spicy|bit less spicy|thoda kam)\b/.test(t)) out.relativeSpice = "less";
  else if (/\b(more|extra)\b.*\b(spicy|spice)|\bspicier\b/.test(t)) out.relativeSpice = "more";
  else if (/\b(not spicy|non[- ]?spicy|mild|low spice|no spice|zero spice|bland|kam teekha)\b/.test(t)) out.spice = "mild";
  else if (/\b(spicy|very spicy|hot|fiery|teekha|chatpata)\b/.test(t)) out.spice = "hot";
  if (/\b(cheaper|less expensive|lower price|sasta)\b/.test(t)) out.cheaper = true;

  // --- diet statements (session-level)
  if (/\b(non[- ]?veg(etarian)?)\b/.test(t) && !/\bno non/.test(t)) out.diet = "nonveg";
  if (/\b(vegetarian|veg|pure veg|shakahari)\b/.test(t) && !/non[- ]?veg/.test(t)) { out.diet = "veg"; out.wantsVeg = true; }
  if (/\bjain\b/.test(t)) out.diet = "jain";
  if (/\beggetarian\b/.test(t)) out.diet = "eggetarian";

  // --- allergens: "allergic to X", "no X", "without X", "X free", "X-free"
  const words: string[] = [];
  for (const m of t.matchAll(/(?:allergic to|allergy to|allergies?:?|intolerant to|avoid|no|without|free of|exclude)\s+((?:[a-z_-]+(?:\s*(?:,|and|&)\s*)?){1,3})/g)) words.push(...m[1]!.split(/\s*(?:,|and|&)\s*|\s+/));
  for (const m of t.matchAll(/\b([a-z_]+)[ -]free\b/g)) words.push(m[1]!);
  if (/allerg/.test(t)) out.allergyStatement = true;
  out.excludeAllergens = normalizeAllergens(words.filter((w) => w && w !== "and").map((w) => w.replace(/s$/, "") === "nut" ? "nuts" : w)).allergens;

  if (/\b(recommend|surprise me|whatever (they|you)|your choice|best seller|bestseller|chef'?s? special|you choose|you pick|anything)\b/.test(t)) out.recommend = true;

  // --- cuisine / category
  for (const [re, c] of CUISINES) if (re.test(t)) { out.cuisine = c; break; }
  if (/\b(dessert|sweet|sweets|mithai|ice cream|pudding)\b/.test(t)) out.category = "dessert";
  else if (/\b(light|healthy|salad|low cal|diet)\b/.test(t)) out.category = "light";
  else if (/\b(snack|snacks|chaat|bite|nibble)\b/.test(t)) out.category = "snack";
  else if (/\b(lunch|dinner|breakfast|meal)\b/.test(t)) out.category = "meal";

  // --- restaurant reference: "from X" / "at X" followed by capitalised name + number in the ORIGINAL text
  const rr = /\b(?:from|at|of)\s+((?:[A-Z][A-Za-z']+\s+){1,3}\d{1,3}|(?:[A-Z][A-Za-z']+\s+){1,2}[A-Z][A-Za-z']+)/.exec(text);
  if (rr) out.restaurantRef = rr[1]!.trim();

  // --- dish phrase = what is left after removing every non-food word
  const phraseWords = rest.replace(/[0-9₹.,]/g, " ").split(/\s+/).filter(Boolean)
    .filter((w) => !FILLER.has(w) && !FILLER.has(stem(w)))
    .map(stem)
    .filter((w) => !["allergic", "allergy", "soy", "peanut", "dairy", "gluten", "egg", "shellfish", "nut", "tree"].includes(w) || /\b(egg)\b/.test(w) && false);
  let phrase = phraseWords.join(" ");
  // drop restaurant reference words and cuisine/category words from the dish phrase
  if (out.restaurantRef) for (const w of out.restaurantRef.toLowerCase().split(/\s+/)) phrase = phrase.replace(new RegExp(`\\b${stem(w)}\\b`, "g"), " ");
  if (out.cuisine && !/biryani|dosa|idli|vada/.test(phrase)) phrase = phrase.replace(/\b(chinese|south indian|north indian|seafood|street|indian|south|north)\b/g, " ");
  if (out.category === "dessert") phrase = phrase.replace(/\b(dessert|sweet|mithai)\b/g, " ");
  if (out.category === "light") phrase = phrase.replace(/\b(light|healthy|salad)\b/g, " ");
  out.phrase = phrase.replace(/\s+/g, " ").trim();
  // "egg fried rice" must keep "egg": it is part of the dish name, not an exclusion
  if (/\begg\b/.test(t) && !/(no|without|allerg|free|avoid)\s+egg/.test(t) && !out.phrase.includes("egg")) out.phrase = `egg ${out.phrase}`.trim();
  return out;
}

export const DIET_STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export const stricterDiet = (a: Diet, b?: Diet): Diet => (b && DIET_STRICTNESS[b] > DIET_STRICTNESS[a] ? b : a);
export { normalizeDiet };

/** "make it two", "make it 3", "2 instead", "double it". */
export function parseQuantityEdit(text: string): number | null {
  const t = norm(text);
  const m = /\b(?:make (?:it|that)|change (?:it|that|the quantity) to|set (?:it|quantity) to|quantity (?:to|=)|i want|let'?s (?:do|have)|actually|bas)\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b(?!\s*(?:min|rs))/.exec(t)
    ?? /^(?:(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:of (?:them|those|it)|instead|please|pls))/.exec(t);
  if (m) { const n = WORD_NUM[m[1]!] ?? Number(m[1]); return n >= 1 && n <= 50 ? n : null; }
  if (/\bdouble (it|that)\b/.test(t)) return 2;
  return null;
}

export const wantsTrack = (t: string) => /\b(track|where('?s| is) my|status|kahan hai|how long|eta of|when will (it|my)|order status)\b/i.test(t);
export const wantsCancelOrder = (t: string) => /\bcancel (my |the |this |that )?(order|it)\b|\border cancel\b/i.test(t);
export const wantsCart = (t: string) => /\b(show|view|see|what'?s in|check|open)\b.*\bcart\b|^cart$/i.test(t.trim());
export const wantsUsual = (t: string) => /\b(my usual|the usual|usual order|same as (last time|before)|order again|reorder|repeat (my )?(last )?order)\b/i.test(t);
export const wantsSwap = (t: string) => /\b(swap|replace|instead of|switch|change (the )?\w+ (to|for|with)|something (less|more|else|different|cheaper)|less spicy|milder|cheaper|another (one|option)|something else)\b/i.test(t);
export const wantsRemove = (t: string) => /\b(remove|delete|drop|take out|take off|hata do|nikal do)\b/i.test(t);
export const wantsAdd = (t: string) => /^\s*(also|and|plus|add|include|aur)\b|\b(add|include|also (add|get|want)|one more)\b/i.test(t);
export const wantsClear = (t: string) => /\b(clear|empty|reset)\b.*\bcart\b|\bstart over\b/i.test(t);
