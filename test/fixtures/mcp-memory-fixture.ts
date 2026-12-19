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
 *   missing-remember-tool  tools/list omits memory_remember
 *   remember-iserror       memory_remember returns a tool error (isError: true)
 *   remember-text-only     memory_remember schema omits keywords/importance (legacy server)
 *   remember-keywords-only schema declares keywords but omits importance
 *
 * Env (all optional):
 *   FIXTURE_PID_FILE      writes its PID (for kill verification)
 *   FIXTURE_PROBE_FILE    writes selected process.env for env-whitelist tests
 *   FIXTURE_COUNT_FILE    appends one line per `initialize` (no-retry check)
 *   FIXTURE_INIT_FILE     appends the clientInfo received on initialize
 *   FIXTURE_REMEMBER_FILE writes the arguments of a memory_remember call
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
      has_path: process.env.PATH !== undefined && process.env.PATH !== "",
      python_utf8: process.env.PYTHONUTF8 ?? null,
      python_io_encoding: process.env.PYTHONIOENCODING ?? null
    })
  );
}

if (mode === "exit-nonzero") {
  process.exit(3);
}

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const TOOLS: Array<{
  name: string;
  description: string;
  inputSchema: { type: string; properties?: Record<string, unknown> };
}> = [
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
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "memory_remember",
    description: "Store one memory",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        keywords: { type: "string" },
        importance: { type: "number" }
      }
    }
  }
];

if (mode === "anchor-aware") {
  TOOLS.find((t) => t.name === "echo_args")!.inputSchema.properties = {
    query: { type: "string" },
    limit: { type: "number" },
    anchor_scope: { type: "string" },
    meta: { type: "string" },
  };
  TOOLS.find((t) => t.name === "memory_search")!.inputSchema.properties!["anchor_scope"] = {
    type: "string",
  };
  TOOLS.find((t) => t.name === "memory_remember")!.inputSchema.properties!["meta"] = {
    type: "string",
  };
}

if (mode === "remember-text-only") {
  const props = TOOLS.find((t) => t.name === "memory_remember")!.inputSchema.properties!;
  delete props.keywords;
  delete props.importance;
}
if (mode === "remember-keywords-only") {
  delete TOOLS.find((t) => t.name === "memory_remember")!.inputSchema.properties!.importance;
}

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
    if (process.env.FIXTURE_INIT_FILE) {
      appendFileSync(
        process.env.FIXTURE_INIT_FILE,
        JSON.stringify(msg.params?.clientInfo ?? null) + "\n"
      );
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
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools:
          mode === "missing-remember-tool"
            ? TOOLS.filter((t) => t.name !== "memory_remember")
            : TOOLS
      }
    });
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

    if (name === "memory_remember") {
      if (mode === "remember-iserror") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "memory store failed" }],
            isError: true
          }
        });
        return;
      }
      if (process.env.FIXTURE_REMEMBER_FILE) {
        appendFileSync(
          process.env.FIXTURE_REMEMBER_FILE,
          JSON.stringify({ name, arguments: args }) + "\n"
        );
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: `remembered: ${String(args.text ?? "")}` }]
        }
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
