process.env.DB_PATH = ":memory:";
process.env.ENABLE_DEV_ENDPOINTS = "1";
process.env.SEED_DEMO_USERS = "0";
process.env.AGENT_MODE = "rules";

import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { createApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");

let server: Server | null = null;
export let BASE = "";

export async function startApp() {
  if (server) return BASE;
  const app = createApp();
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  BASE = `http://127.0.0.1:${(server!.address() as any).port}`;
  return BASE;
}
export async function stopApp() { await new Promise((r) => server?.close(r)); server = null; }

export async function evalUser(profile: Record<string, unknown>) {
  const res = await fetch(`${BASE}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  return (await res.json()) as { token: string; user_id: string };
}

export async function mcpClient(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ? JSON.parse(r.content[0].text) : {};
    return { isError: !!r.isError, data: r.isError ? text.error : (r.structuredContent ?? text), raw: r };
  };
  return { client, call };
}

/** Raw dataset helpers (read straight from SQLite so tests do not depend on domain filters). */
export const q = (sql: string, ...a: any[]) => db().prepare(sql).all(...a) as any[];
export function findDish(city: string, where: string, ...args: any[]) {
  return q(`SELECT d.*, r.name rname FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=? AND r.is_open=1 AND ${where} ORDER BY d.id LIMIT 1`, city, ...args)[0];
}
