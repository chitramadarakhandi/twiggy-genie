import { db } from "../db.js";
import type { Diet } from "../domain/policy.js";

export interface SeenDish {
  id: string; name: string; price: number; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean; spice_level: number;
  allergens: string[]; prep_minutes: number; eta_minutes: number; rating: number; restaurant_id: string; restaurant_name: string;
}
export interface Pending {
  confirmation_id: string;
  total: number;
  reasons: string[];
  /** Turn number in which the preview was shown to the user. */
  previewTurn: number;
  /** Count of distinct later turns in which the user said a plain yes. Orders needing an override need 2. */
  acks: number;
  lastAckTurn: number;
}
export interface Session {
  /** Request-level constraints the user stated in chat. They tighten, never loosen, the server-side profile. */
  diet?: Diet;
  allergens: string[];
  maxTotal?: number;
}
export interface GenieState {
  turn: number;
  pending: Pending | null;
  session: Session;
  /** The dish the user most recently asked for (target of "make it two" / "swap"). */
  lastItem: { dish_id: string; name: string; restaurant_id: string } | null;
  seen: Record<string, SeenDish>;
  /** Set when the previous assistant turn asked a clarifying question; the next message is treated as its answer. */
  clarifying: { originalText: string } | null;
  /** Options we proposed (alternatives / closest matches); a bare "yes" or "1" picks from them. */
  offers: { dish_id: string; qty: number }[] | null;
}
export interface Stored { messages: any[]; state: GenieState }

export const freshState = (): GenieState => ({ turn: 0, pending: null, session: { allergens: [] }, lastItem: null, seen: {}, clarifying: null, offers: null });

export function loadConversation(userId: string): Stored {
  const r = db().prepare("SELECT messages, state FROM conversations WHERE user_id=?").get(userId) as any;
  if (!r) return { messages: [], state: freshState() };
  const state = { ...freshState(), ...JSON.parse(r.state) } as GenieState;
  return { messages: JSON.parse(r.messages), state };
}
export function saveConversation(userId: string, s: Stored) {
  // keep the persisted state small: only the most recent 150 dishes
  const keys = Object.keys(s.state.seen);
  if (keys.length > 150) for (const k of keys.slice(0, keys.length - 150)) delete s.state.seen[k];
  db().prepare("INSERT INTO conversations (user_id,messages,state,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET messages=excluded.messages,state=excluded.state,updated_at=excluded.updated_at")
    .run(userId, JSON.stringify(s.messages), JSON.stringify(s.state), Date.now());
}
export function resetConversation(userId: string) {
  db().prepare("DELETE FROM conversations WHERE user_id=?").run(userId);
}
