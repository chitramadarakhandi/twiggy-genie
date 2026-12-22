import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../config.js";

export interface ToolOutcome { ok: boolean; data: any }

/** Thin wrapper over the real MCP client. Genie talks to Twiggy exactly like Claude Desktop or Cursor would. */
export class McpSession {
  private constructor(private client: Client) {}
  static async open(token: string, url?: string): Promise<McpSession> {
    const target = url ?? process.env.SELF_MCP_URL ?? `http://127.0.0.1:${config.port}/mcp`;
    const client = new Client({ name: "twiggy-genie", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(target), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return new McpSession(client);
  }
  async tools() { return (await this.client.listTools()).tools; }
  async call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const r: any = await this.client.callTool({ name, arguments: args });
    let data: any = r.structuredContent;
    if (!data) { try { data = JSON.parse(r.content?.[0]?.text ?? "{}"); } catch { data = { raw: r.content?.[0]?.text }; } }
    return r.isError ? { ok: false, data: data.error ?? data } : { ok: true, data };
  }
  async close() { await this.client.close().catch(() => {}); }
}
