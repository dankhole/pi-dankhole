import { createInterface } from "node:readline";

// Minimal local MCP server for a real Pi Codemode → MCP round trip.
const tool = {
  name: "lookup",
  description: "Return a fixture result",
  inputSchema: { type: "object", properties: {} },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "worker-fixture", version: "1.0.0" },
    };
  } else if (method === "tools/list") {
    result = { tools: [tool] };
  } else if (method === "tools/call" && params.name === tool.name) {
    result = { content: [{ type: "text", text: "mcp-fixture-result" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...(result
    ? { result }
    : { error: { code: -32601, message: "Method not found" } }) }) + "\n");
}
