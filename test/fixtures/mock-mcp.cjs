const readline = require("node:readline");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  let result;
  if (message.method === "initialize") {
    result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "symphony-test", version: "1.0" } };
  } else if (message.method === "tools/list") {
    result = { tools: [{ name: "inspect", description: "Inspect a local fixture", inputSchema: {
      type: "object", properties: { scope: { type: "string" } }, required: ["scope"], additionalProperties: false,
    } }] };
  } else if (message.method === "tools/call") {
    const scope = message.params.arguments.scope;
    result = { content: [{ type: "text", text: `fixture:${scope === "cwd" ? process.cwd() : scope}` }] };
  } else if (message.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\n");
    return;
  }
  if (message.id !== undefined) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n"); }
});
