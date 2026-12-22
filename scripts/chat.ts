// Dev helper: node --import tsx scripts/chat.ts '{"diet":"veg","allergens":[],"city":"Pune"}' "message 1" "message 2"
process.env.DB_PATH=":memory:"; process.env.SEED_DEMO_USERS="0"; process.env.AGENT_MODE="rules";
const { createApp } = await import("../src/server.js");
const { createEvalUser } = await import("../src/domain/auth.js");
const { runTurn } = await import("../src/agent/genie.js");
const app = createApp();
const s: any = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
process.env.SELF_MCP_URL = `http://127.0.0.1:${s.address().port}/mcp`;
const [, , profileJson, ...msgs] = process.argv;
const { user } = createEvalUser(JSON.parse(profileJson!));
for (const m of msgs) {
  console.log("\n> " + m);
  const r = await runTurn(user, m, () => {}, { mcpUrl: process.env.SELF_MCP_URL });
  console.log(r.text); console.log("  [tools: " + r.events.filter((e: any) => e.type === "tool_call").map((e: any) => e.name + JSON.stringify(e.args).slice(0, 80)).join(" | ") + "]");
}
process.exit(0);
