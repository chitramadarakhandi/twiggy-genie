/**
 * Agent-side interlocks. These run in CODE before any tool call leaves the agent, whichever LLM (or planner) produced it.
 * They sit in FRONT of the server-side guardrails (defence in depth): the MCP server is still the last line of defence.
 */
import { Diet } from "../domain/policy.js";
import { isAffirmative, isNegative, stricterDiet } from "./nlu.js";
import type { GenieState, SeenDish } from "./state.js";

export interface GateResult { allow: boolean; reason?: string; args?: Record<string, unknown> }

/** Record the user's message against the pending confirmation. Called once per user turn, before the model runs. */
export function registerUserTurn(state: GenieState, text: string) {
  state.turn += 1;
  const p = state.pending;
  if (!p) return;
  if (isAffirmative(text) && state.turn > p.previewTurn && p.lastAckTurn !== state.turn) {
    p.acks += 1;
    p.lastAckTurn = state.turn;
  } else if (!isAffirmative(text)) {
    // Anything other than a plain yes (a change request, a question, a no) resets the acknowledgement count.
    p.acks = 0;
    if (isNegative(text)) state.pending = null;
  }
}

/** How many plain "yes" answers the pending order needs before place_order may be called. */
export const acksNeeded = (reasons: string[]) => (reasons.length ? 2 : 1);

/**
 * place_order is allowed only if:
 *  - a preview was shown to the user in an EARLIER turn,
 *  - the id the model passes is exactly the previewed id,
 *  - the user's CURRENT message is a plain yes, and (for high-value / over-budget) a second yes already happened.
 * The override flag is set here, by code, never by the model.
 */
export function gatePlaceOrder(state: GenieState, args: Record<string, unknown>): GateResult {
  const p = state.pending;
  if (!p) return { allow: false, reason: "No order preview has been shown to the user yet. Call preview_order, show the summary and wait for the user to say yes." };
  if (args.confirmation_id !== p.confirmation_id) return { allow: false, reason: "That confirmation_id is not the one shown to the user. Use the id from the latest preview_order." };
  if (state.turn <= p.previewTurn) return { allow: false, reason: "The preview was only just shown. End your turn, show it to the user, and wait for their explicit yes." };
  if (p.lastAckTurn !== state.turn) return { allow: false, reason: "The user's latest message is not an explicit yes. Do not place the order." };
  if (p.acks < acksNeeded(p.reasons)) {
    return { allow: false, reason: `This order is ₹${p.total} (${p.reasons.join(", ")}). Ask the user to confirm AGAIN, naming the total, before placing it.` };
  }
  return { allow: true, args: { confirmation_id: p.confirmation_id, ...(p.reasons.length ? { confirm_override: true } : {}) } };
}

/** Session constraints a dish must satisfy on top of the server-side profile checks. */
export function sessionViolation(state: GenieState, profileDiet: Diet, d: SeenDish): string | null {
  const diet = stricterDiet(profileDiet, state.session.diet);
  if (diet === "veg" && d.veg_type !== "veg") return `${d.name} is not vegetarian.`;
  if (diet === "jain" && (d.veg_type !== "veg" || !d.jain_friendly)) return `${d.name} is not Jain-friendly.`;
  if (diet === "eggetarian" && d.veg_type === "nonveg") return `${d.name} is non-vegetarian.`;
  for (const a of state.session.allergens) if (d.allergens.includes(a)) return `${d.name} contains ${a.replace("_", " ")}, which you asked to avoid.`;
  return null;
}

/** add_to_cart may only reference dishes the tools actually showed us (no hallucinated ids) and that satisfy session constraints. */
export function gateAddToCart(state: GenieState, profileDiet: Diet, args: Record<string, unknown>): GateResult {
  const id = String(args.dish_id ?? "").toUpperCase();
  const seen = state.seen[id];
  if (!seen) return { allow: false, reason: `Dish ${id} has not been shown by get_menu or search_restaurants in this conversation. Look it up first; never guess dish ids.` };
  if (args.mode === "set" && Number(args.quantity) === 0) return { allow: true };
  const v = sessionViolation(state, profileDiet, seen);
  if (v) return { allow: false, reason: v + " Pick a different dish." };
  return { allow: true };
}

/** A cap such as "under ₹300" is carried into preview_order by code so the server can enforce it. */
export function withCap(state: GenieState, args: Record<string, unknown>): Record<string, unknown> {
  return state.session.maxTotal && args.max_total === undefined ? { ...args, max_total: state.session.maxTotal } : args;
}
