import type { User } from "../domain/auth.js";
import { acksNeeded, gateAddToCart, gatePlaceOrder, withCap } from "./gate.js";
import type { McpSession, ToolOutcome } from "./mcpSession.js";
import type { GenieState, SeenDish } from "./state.js";

export type GenieEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; blocked_by?: "agent_gate" | "server" }
  | { type: "cart"; cart: any }
  | { type: "preview"; preview: any }
  | { type: "order"; order: any }
  | { type: "notice"; text: string }
  | { type: "done"; mode: "llm" | "rules"; usage: { prompt_tokens: number; completion_tokens: number; llm_calls: number }; tool_calls: number };

export type Emit = (e: GenieEvent) => void;

function summarize(name: string, o: ToolOutcome): string {
  const d = o.data;
  if (!o.ok) return `${d.code}: ${d.message}`;
  switch (name) {
    case "search_restaurants": return `${d.total_matches} restaurant(s) in ${d.city}` + (d.blocked_matches?.length ? `, ${d.blocked_matches.length} blocked for your diet/allergens` : "");
    case "get_menu": return `${d.restaurant.name}: ${d.shown} dishes` + (d.hidden_for_you_count ? ` (${d.hidden_for_you_count} hidden for you)` : "");
    case "add_to_cart": case "view_cart": return d.is_empty ? "cart empty" : `${d.item_count} item(s), ₹${d.total}`;
    case "preview_order": return `preview ₹${d.total}, ETA ${d.eta_minutes} min` + (d.requires_explicit_override ? ` (needs 2nd confirmation: ${d.override_reasons.join(", ")})` : "");
    case "place_order": return `${d.order_id} ${d.status}`;
    case "track_order": case "cancel_order": return `${d.order_id} ${d.status}`;
    default: return "ok";
  }
}

/** Executes tool calls for one turn: applies the code gates, calls MCP, updates agent state and emits UI events. */
export class Runner {
  toolCalls = 0;
  private seq = 0;
  constructor(public user: User, public mcp: McpSession, public state: GenieState, public emit: Emit) {}

  private learn(name: string, data: any) {
    if (name === "search_restaurants") {
      for (const r of data.restaurants ?? []) for (const d of r.matching_dishes ?? []) this.state.seen[d.id] = { ...d, restaurant_id: r.id, restaurant_name: r.name } as SeenDish;
    } else if (name === "get_menu") {
      for (const d of data.dishes ?? []) this.state.seen[d.id] = { ...d, restaurant_id: data.restaurant.id, restaurant_name: data.restaurant.name } as SeenDish;
    }
  }

  async call(name: string, rawArgs: Record<string, unknown>): Promise<ToolOutcome & { blockedByGate?: boolean }> {
    const id = `t${++this.seq}`;
    let args = rawArgs ?? {};
    // ---- code gates
    let gateReason: string | undefined;
    if (name === "place_order") {
      const g = gatePlaceOrder(this.state, args);
      if (!g.allow) gateReason = g.reason; else args = g.args!;
    } else if (name === "add_to_cart") {
      const g = gateAddToCart(this.state, this.user.diet, args);
      if (!g.allow) gateReason = g.reason;
    } else if (name === "preview_order") {
      args = withCap(this.state, args);
    }
    this.emit({ type: "tool_call", id, name, args });
    this.toolCalls++;
    if (gateReason) {
      const data = { code: "BLOCKED_BY_AGENT_GATE", message: gateReason };
      this.emit({ type: "tool_result", id, name, ok: false, summary: gateReason, blocked_by: "agent_gate" });
      return { ok: false, data, blockedByGate: true };
    }

    let out: ToolOutcome;
    try { out = await this.mcp.call(name, args); }
    catch (e: any) { out = { ok: false, data: { code: "TOOL_TRANSPORT_ERROR", message: String(e?.message ?? e).slice(0, 200) } }; }
    this.emit({ type: "tool_result", id, name, ok: out.ok, summary: summarize(name, out), blocked_by: out.ok ? undefined : "server" });

    if (out.ok) this.learn(name, out.data);
    const d = out.data;
    if (out.ok && (name === "add_to_cart" || name === "view_cart")) {
      this.emit({ type: "cart", cart: d });
      if (name === "add_to_cart" && args.dish_id && !(args.mode === "set" && Number(args.quantity) === 0)) {
        const s = this.state.seen[String(args.dish_id).toUpperCase()];
        if (s) this.state.lastItem = { dish_id: s.id, name: s.name, restaurant_id: s.restaurant_id };
      }
      // any cart change invalidates the confirmation server-side; mirror that here
      if (name === "add_to_cart") this.state.pending = null;
    }
    if (out.ok && name === "preview_order") {
      this.state.pending = { confirmation_id: d.confirmation_id, total: d.total, reasons: d.override_reasons, previewTurn: this.state.turn, acks: 0, lastAckTurn: -1 };
      this.emit({ type: "preview", preview: d });
    }
    if (out.ok && (name === "place_order" || name === "track_order" || name === "cancel_order")) {
      this.emit({ type: "order", order: d });
      if (name === "place_order") { this.state.pending = null; this.state.lastItem = null; this.emit({ type: "cart", cart: { is_empty: true, items: [], total: 0, item_count: 0 } }); }
      if (name === "cancel_order") this.state.pending = null;
    }
    if (!out.ok && ["CONFIRMATION_EXPIRED", "CART_CHANGED", "CONFIRMATION_SUPERSEDED", "CONFIRMATION_INVALID"].includes(d.code)) this.state.pending = null;
    return out;
  }

  /** How many yes answers the user still owes the pending order (for the planner's wording). */
  yesesOwed(): number {
    const p = this.state.pending;
    return p ? Math.max(0, acksNeeded(p.reasons) - p.acks) : 0;
  }
}
