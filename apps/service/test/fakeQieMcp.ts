import { createServer, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

/**
 * A stand-in for the QIE MCP server's QIE ID tools (qie_resolve_name, qie_reverse_lookup), stateless over
 * streamable HTTP, so the CLI's real McpQieIdResolver runs against it. `names` maps name.qie -> address;
 * `reverse` overrides the reverse lookup (to test a name whose address does not point back).
 */
export async function startFakeQieMcp(names: Record<string, string>, reverse: Record<string, string> = {}): Promise<{ url: string; close: () => void }> {
  const build = () => {
    const mcp = new McpServer({ name: "fake-qie", version: "0.0.0" });
    const text = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }] });
    mcp.tool("qie_resolve_name", { name: z.string(), network: z.string().optional() }, async ({ name }) => text(names[name.toLowerCase()] ? { address: names[name.toLowerCase()] } : {}));
    mcp.tool("qie_reverse_lookup", { address: z.string(), network: z.string().optional() }, async ({ address }) => {
      const a = address.toLowerCase();
      const over = Object.entries(reverse).find(([k]) => k.toLowerCase() === a)?.[1];
      const name = over ?? Object.entries(names).find(([, v]) => v.toLowerCase() === a)?.[0];
      return text(name ? { name } : {});
    });
    return mcp;
  };
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void transport.close());
    await build().connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, close: () => server.close() };
}
