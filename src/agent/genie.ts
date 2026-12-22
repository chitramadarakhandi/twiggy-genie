import { config, llmEnabled } from "../config.js";
import type { User } from "../domain/auth.js";
import { getUser } from "../domain/auth.js";
import { registerUserTurn } from "./gate.js";
import { runLlm, toOpenAiTools, ChatMsg } from "./llm.js";
import { McpSession } from "./mcpSession.js";
import { parseRequest } from "./nlu.js";
import { applyStatedConstraints, runRules } from "./rules.js";
import { Emit, GenieEvent, Runner } from "./runner.js";
import { loadConversation, saveConversation } from "./state.js";

export interface GenieOptions {
  /** MCP endpoint to talk to (defaults to this server). */
  mcpUrl?: string;
  /** Pause between streamed chunks of the rules planner's reply (UI nicety; 0 for evals). */
  streamDelayMs?: number;
  forceMode?: "llm" | "rules";
}
export interface TurnResult { text: string; mode: "llm" | "rules"; toolCalls: number; usage: { prompt_tokens: number; completion_tokens: number; llm_calls: number }; events: GenieEvent[] }

const locks = new Map<string, Promise<unknown>>();
/** One turn at a time per user, so two tabs cannot interleave tool calls on the same cart. */
function serial<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(userId, next.catch(() => {}));
  return next;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function runTurn(userIn: User, text: string, onEvent: Emit, opts: GenieOptions = {}): Promise<TurnResult> {
  return serial(userIn.id, async () => {
    const t = text.trim().slice(0, 1000);
    const user = getUser(userIn.id) ?? userIn; // fresh profile
    const stored = loadConversation(user.id);
    const state = stored.state;
    const events: GenieEvent[] = [];
    const emit: Emit = (e) => { events.push(e); onEvent(e); };
    registerUserTurn(state, t);

    let spoken = "";
    const say = async (s: string) => {
      spoken += s;
      // stream in small word groups so the UI feels live; the delay is cosmetic
      const parts = s.match(/\S+\s*/g) ?? [s];
      for (let i = 0; i < parts.length; i += 3) {
        emit({ type: "text", text: parts.slice(i, i + 3).join("") });
        if (opts.streamDelayMs) await sleep(opts.streamDelayMs);
      }
    };

    const session = await McpSession.open(await tokenFor(user), opts.mcpUrl);
    const runner = new Runner(user, session, state, emit);
    let mode: "llm" | "rules" = opts.forceMode ?? (llmEnabled() ? "llm" : "rules");
    let usage = { prompt_tokens: 0, completion_tokens: 0, llm_calls: 0 };
    const produced: ChatMsg[] = [];
    try {
      if (mode === "llm") {
        try {
          await applyStatedConstraints(runner, t, parseRequest(t), say);
          const tools = toOpenAiTools(await session.tools());
          const r = await runLlm(runner, stored.messages as ChatMsg[], t, (d) => { spoken += d; emit({ type: "text", text: d }); }, tools);
          usage = r.usage; produced.push(...r.produced);
        } catch (e: any) {
          // Provider down / rate-limited: keep the user moving with the deterministic planner.
          emit({ type: "notice", text: `LLM unavailable (${String(e?.message ?? e).slice(0, 80)}); using the built-in planner for this reply.` });
          mode = "rules";
        }
      }
      if (mode === "rules") {
        await runRules(runner, t, say);
        produced.push({ role: "user", content: t }, { role: "assistant", content: spoken });
      }
    } finally {
      await session.close();
    }
    stored.messages = [...stored.messages, ...produced].slice(-80);
    saveConversation(user.id, stored);
    const done: GenieEvent = { type: "done", mode, usage, tool_calls: runner.toolCalls };
    emit(done);
    return { text: spoken.trim(), mode, toolCalls: runner.toolCalls, usage, events };
  });
}

/** Genie authenticates to MCP as the user with a short-lived per-conversation token, exactly like an external client. */
import { createHash } from "node:crypto";
import { db } from "../db.js";
async function tokenFor(user: User): Promise<string> {
  const { randomBytes } = await import("node:crypto");
  const token = `tw_session_${randomBytes(24).toString("hex")}`;
  const now = Date.now();
  db().prepare("INSERT INTO tokens (token_hash,user_id,kind,created_at,expires_at) VALUES (?,?,?,?,?)")
    .run(createHash("sha256").update(token).digest("hex"), user.id, "session", now, now + 5 * 60_000);
  return token;
}
export { config };
