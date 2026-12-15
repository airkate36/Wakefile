import { spawn } from "node:child_process";
import { AgentIdentityError } from "../errors.js";
import type {
  Isolation,
  MemoryItem,
  MemoryProvider,
  ProviderConfig,
  ProviderInfo,
  RecallRequest
} from "../types.js";

/**
 * Environment variables a spawned MCP child may inherit. This is a minimal,
 * OS-level whitelist: it lets a binary resolve itself and write temp files,
 * but never leaks host tokens or agent-identity secrets. Everything else is
 * dropped unless the provider config names it explicitly.
 */
const INHERITED_ENV_WHITELIST = new Set([
  "path",
  "systemroot",
  "windir",
  "comspec",
  "pathext",
  "os",
  "temp",
  "tmp",
  "tmpdir",
  "home",
  "homedrive",
  "homepath",
  "userprofile",
  "user",
  "username",
  "logname",
  "lang",
  "lc_all",
  "lc_ctype",
  "shell",
  "term",
  "programfiles",
  "programfiles(x86)",
  "commonprogramfiles",
  "number_of_processors",
  "processor_architecture",
  "processor_level"
]);

const MCP_PROTOCOL_VERSION = "2024-11-05";

/**
 * Expands `${IDENTITY_DIR}` into the absolute identity directory and rejects
 * every other variable reference. v0.1 deliberately does not expand host
 * environment variables (no token injection into provider configs).
 */
function expandValue(value: string, identityDir: string): string {
  const stripped = value.split("${IDENTITY_DIR}").join("");
  if (/\$\{[^}]*\}/.test(stripped) || /\$[A-Za-z_]/.test(stripped)) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `provider env/args values may only use the \${IDENTITY_DIR} placeholder (got "${value}")`
    );
  }
  return value.split("${IDENTITY_DIR}").join(identityDir);
}

function buildChildEnv(
  configEnv: Record<string, string>,
  identityDir: string
): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && INHERITED_ENV_WHITELIST.has(key.toLowerCase())) {
      inherited[key] = value;
    }
  }
  const env: Record<string, string> = { ...inherited };
  for (const [key, value] of Object.entries(configEnv)) {
    env[key] = expandValue(value, identityDir);
  }
  return env;
}

/**
 * Maps an MCP `tools/call` result into MemoryItems. Only text content blocks
 * are used; each maps to `{ text, source: "mcp:<tool>" }`.
 */
function mapContent(result: unknown, toolName: string): MemoryItem[] {
  const content =
    result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)
      ? ((result as { content: unknown[] }).content)
      : [];
  const items: MemoryItem[] = [];
  for (const block of content) {
    if (block === null || block === undefined) {
      continue;
    }
    const text =
      typeof block === "string"
        ? block
        : typeof (block as { text?: unknown }).text === "string"
          ? ((block as { text: string }).text)
          : undefined;
    if (text === undefined) {
      continue;
    }
    items.push({ text, source: `mcp:${toolName}` });
  }
  return items;
}

/**
 * MCP stdio provider. Spawns the configured command once per recall call,
 * performs the `initialize → notifications/initialized → tools/list →
 * tools/call` handshake over NDJSON JSON-RPC, then terminates the child.
 *
 * No retry loop exists: a malformed response, a missing tool, a non-zero
 * exit, or a timeout each fail exactly once.
 */
export class McpProvider implements MemoryProvider {
  readonly #command: string;
  readonly #args: string[];
  readonly #env: Record<string, string>;
  readonly #tool: string;
  readonly #bindingArgs: Record<string, string>;

  constructor(identityDir: string, name: string, cfg: ProviderConfig) {
    if (cfg.trusted !== true) {
      throw new AgentIdentityError(
        "PROVIDER_UNTRUSTED",
        `mcp provider "${name}" is not trusted; run \`agent-id trust <id> ${name}\` first`
      );
    }

    const isolation: Isolation = cfg.isolation ?? "per-process-env";
    if (isolation !== "per-process-env") {
      throw new AgentIdentityError(
        "ISOLATION_UNSUPPORTED",
        `mcp provider "${name}" only supports "per-process-env" isolation in v0.1 (got "${isolation}")`
      );
    }

    if (!cfg.command || cfg.command.trim().length === 0) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `mcp provider "${name}" is missing a "command"`
      );
    }
    const tool = cfg.tools?.recall?.tool;
    if (!tool || tool.trim().length === 0) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `mcp provider "${name}" is missing "tools.recall.tool"`
      );
    }

    this.#command = cfg.command;
    this.#args = (cfg.args ?? []).map((arg) => expandValue(arg, identityDir));
    this.#env = buildChildEnv(cfg.env ?? {}, identityDir);
    this.#tool = tool;
    this.#bindingArgs = {};
    for (const [key, value] of Object.entries(cfg.tools?.recall?.args ?? {})) {
      if (value === "$query" || value === "$limit") {
        this.#bindingArgs[key] = value;
      } else {
        this.#bindingArgs[key] = expandValue(value, identityDir);
      }
    }
  }

  info(): Promise<ProviderInfo> {
    return Promise.resolve({
      api: 1,
      capabilities: ["recall"],
      isolation: "per-process-env"
    });
  }

  recall(req: RecallRequest): Promise<MemoryItem[]> {
    return new Promise<MemoryItem[]>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.#command, this.#args, {
          env: this.#env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: false
        });
      } catch (error) {
        reject(
          new AgentIdentityError(
            "PROVIDER_ERROR",
            `failed to spawn mcp process: ${errorMessage(error)}`
          )
        );
        return;
      }

      let settled = false;
      let nextId = 1;
      let buffer = "";
      const pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (error: Error) => void }
      >();

      function fail(error: Error): void {
        if (settled) {
          return;
        }
        settled = true;
        req.signal.removeEventListener("abort", onAbort);
        for (const entry of pending.values()) {
          entry.reject(error);
        }
        pending.clear();
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        reject(error);
      }

      function succeed(items: MemoryItem[]): void {
        if (settled) {
          return;
        }
        settled = true;
        req.signal.removeEventListener("abort", onAbort);
        try {
          child.stdin?.end();
        } catch {
          /* ignore */
        }
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve(items);
      }

      function onAbort(): void {
        const reason = req.signal.reason;
        fail(
          reason instanceof AgentIdentityError
            ? reason
            : new AgentIdentityError("PROVIDER_TIMEOUT", "provider call timed out")
        );
      }

      if (req.signal.aborted) {
        onAbort();
        return;
      }
      req.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (error) => {
        fail(
          new AgentIdentityError(
            "PROVIDER_ERROR",
            `failed to start mcp process: ${error.message}`,
            error
          )
        );
      });

      child.on("exit", (code, signal) => {
        if (!settled) {
          fail(
            new AgentIdentityError(
              "PROVIDER_ERROR",
              `mcp process exited before completing (code=${String(code)}, signal=${String(signal)})`
            )
          );
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        // stderr is captured separately and never mixed into stdout parsing.
        void chunk;
      });

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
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

      function handleLine(line: string): void {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          fail(
            new AgentIdentityError(
              "PROVIDER_ERROR",
              "mcp process returned a non-JSON line"
            )
          );
          return;
        }
        if (message === null || typeof message !== "object") {
          fail(
            new AgentIdentityError(
              "PROVIDER_ERROR",
              "mcp process returned an invalid message"
            )
          );
          return;
        }
        const msg = message as { id?: unknown; error?: unknown; result?: unknown };
        if (msg.id === undefined || msg.id === null) {
          // Server-initiated message / notification: nothing to answer.
          return;
        }
        const entry = pending.get(msg.id as number);
        if (!entry) {
          return;
        }
        pending.delete(msg.id as number);
        if (msg.error !== undefined && msg.error !== null) {
          entry.reject(
            new AgentIdentityError(
              "PROVIDER_ERROR",
              `mcp rpc error: ${JSON.stringify(msg.error)}`
            )
          );
        } else {
          entry.resolve(msg.result);
        }
      }

      function send(method: string, params: unknown): Promise<unknown> {
        return new Promise<unknown>((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
          try {
            child.stdin?.write(payload + "\n");
          } catch (error) {
            pending.delete(id);
            rej(
              new AgentIdentityError(
                "PROVIDER_ERROR",
                `failed to write to mcp process: ${errorMessage(error)}`
              )
            );
          }
        });
      }

      const bindingArgs = this.#bindingArgs;
      const buildArgs = (query: string, limit: number): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(bindingArgs)) {
          if (value === "$query") {
            out[key] = query;
          } else if (value === "$limit") {
            out[key] = limit;
          } else {
            out[key] = value;
          }
        }
        return out;
      };

      void (async () => {
        try {
          await send("initialize", {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "agent-identity", version: "0.1.1" }
          });
          try {
            child.stdin?.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/initialized"
              }) + "\n"
            );
          } catch {
            /* ignore */
          }

          const list = await send("tools/list", {});
          const tools =
            list && typeof list === "object" && Array.isArray((list as { tools?: unknown }).tools)
              ? ((list as { tools: Array<{ name?: unknown }> }).tools)
              : [];
          if (!tools.some((tool) => tool && tool.name === this.#tool)) {
            throw new AgentIdentityError(
              "PROVIDER_ERROR",
              `mcp server does not expose tool "${this.#tool}"`
            );
          }

          const result = await send("tools/call", {
            name: this.#tool,
            arguments: buildArgs(req.query, req.limit)
          });
          if (
            result &&
            typeof result === "object" &&
            (result as { isError?: unknown }).isError === true
          ) {
            throw new AgentIdentityError(
              "PROVIDER_ERROR",
              `mcp tools/call reported an error`
            );
          }

          succeed(mapContent(result, this.#tool));
        } catch (error) {
          if (error instanceof AgentIdentityError) {
            fail(error);
          } else {
            fail(
              new AgentIdentityError(
                "PROVIDER_ERROR",
                errorMessage(error)
              )
            );
          }
        }
      })();
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
