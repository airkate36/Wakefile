#!/usr/bin/env node
/**
 * Minimal MCP stdio fixture for provider tests. Reads NDJSON JSON-RPC from
 * stdin and writes responses to stdout. Modes (argv[2]) cover the failure
 * paths the MCP client must handle:
 *   normal        full initialize → tools/list → tools/call flow
 *   hang          never respond (timeout)
 *   bad-json      emit a non-JSON line on every request (illegal response)
 *   bad-after-init  answer initialize (and count it), then emit non-JSON
 *   exit-nonzero  exit(3) immediately (non-zero exit)
 *
 * Env (all optional):
 *   FIXTURE_PID_FILE      writes its PID (for kill verification)
 *   FIXTURE_PROBE_FILE    writes selected process.env for env-whitelist tests
 *   FIXTURE_COUNT_FILE    appends one line per `initialize` (no-retry check)
 */
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "normal";

if (process.env.FIXTURE_PID_FILE) {
  writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));
}
if (process.env.FIXTURE_PROBE_FILE) {
  writeFileSync(
    process.env.FIXTURE_PROBE_FILE,
    JSON.stringify({
      fixture_data: process.env.FIXTURE_DATA ?? null,
      leaked: process.env.AGENT_IDENTITY_LEAK_TEST ?? null,
      has_path: process.env.PATH !== undefined && process.env.PATH !== ""
    })
  );
}

if (mode === "exit-nonzero") {
  process.exit(3);
}

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const TOOLS = [
  {
    name: "memory_search",
    description: "Search memories by query",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" }
      }
    }
  },
  {
    name: "echo_args",
    description: "Echo the received arguments verbatim",
    inputSchema: { type: "object" }
  }
];

const MEMORIES = [
  { id: "m1", text: "user prefers concise answers" },
  { id: "m2", text: "project deadline is Friday" },
  { id: "m3", text: "user dislikes emoji overuse" }
];

function handleLine(line: string): void {
  if (mode === "hang") {
    return;
  }
  if (mode === "bad-json") {
    process.stdout.write("this is not json\n");
    return;
  }

  let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    if (process.env.FIXTURE_COUNT_FILE) {
      appendFileSync(process.env.FIXTURE_COUNT_FILE, "init\n");
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-identity-fixture", version: "0.0.1" }
      }
    });
    return;
  }

  if (mode === "bad-after-init") {
    process.stdout.write("this is not json\n");
    return;
  }

  if (msg.method === "notifications/initialized") {
    return;
  }

  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === "tools/call") {
    const params = msg.params ?? {};
    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    if (name === "memory_search") {
      const query = String(args.query ?? "").toLowerCase();
      const limit = typeof args.limit === "number" ? args.limit : 5;
      const content = MEMORIES.filter((m) =>
        m.text.toLowerCase().includes(query)
      )
        .slice(0, limit)
        .map((m) => ({ type: "text", text: m.text }));
      send({ jsonrpc: "2.0", id: msg.id, result: { content } });
      return;
    }

    if (name === "echo_args") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify(args) }] }
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `unknown tool: ${String(name)}` }
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "method not found" }
  });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) {
      continue;
    }
    handleLine(line);
  }
});
