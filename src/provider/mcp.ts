import { spawn } from "node:child_process";
import { AgentIdentityError, isAgentIdentityError } from "../errors.js";
import { VERSION } from "../version.js";
import { providerConfigFingerprint, providerTrustState } from "./trust.js";
import type {
  Isolation,
  MemoryItem,
  MemoryItemInput,
  MemoryProvider,
  Namespace,
  ProviderConfig,
  ProviderInfo,
  RecallRequest,
  RememberOptions
} from "../types.js";

/**
 * Environment variables a spawned MCP child may inherit. This is a minimal,
 * OS-level whitelist: it lets a binary resolve itself and write temp files,
 * but never leaks host tokens or wakefile secrets. Everything else is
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
  const env: Record<string, string> = {
    ...inherited,
    // v1.5.4: force UTF-8 for Python children. On Chinese Windows Python
    // defaults stdio to the GBK codec, so `ensure_ascii=False` output can raise
    // UnicodeEncodeError inside memory_search. Explicit config.env entries win.
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8"
  };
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
  readonly #anchorArgKey: string | undefined;
  readonly #rememberTool: string | undefined;
  readonly #rememberArgs: Record<string, string>;
  readonly #metaArgKey: string | undefined;

  constructor(identityDir: string, name: string, cfg: ProviderConfig) {
    const trustState = providerTrustState(cfg);
    if (trustState === "untrusted") {
      throw new AgentIdentityError(
        "PROVIDER_UNTRUSTED",
        `mcp provider "${name}" is not trusted; run \`wakefile trust <id> ${name}\` first`
      );
    }
    if (trustState === "config_changed") {
      throw new AgentIdentityError(
        "PROVIDER_UNTRUSTED",
        `mcp provider "${name}" config changed or was never confirmed (trusted_fingerprint missing or stale); run \`wakefile trust <id> ${name}\` to review and confirm the current config`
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
    let anchorArgKey: string | undefined;
    for (const [key, value] of Object.entries(cfg.tools?.recall?.args ?? {})) {
      if (value === "$query" || value === "$limit" || value === "$anchor_scope") {
        this.#bindingArgs[key] = value;
        if (value === "$anchor_scope") anchorArgKey = key;
      } else {
        this.#bindingArgs[key] = expandValue(value, identityDir);
      }
    }
    this.#anchorArgKey = anchorArgKey;

    this.#rememberTool = undefined;
    this.#rememberArgs = {};
    let metaArgKey: string | undefined;
    const rememberBinding = cfg.tools?.remember;
    if (rememberBinding !== undefined) {
      const rememberTool = rememberBinding.tool;
      if (typeof rememberTool !== "string" || rememberTool.trim().length === 0) {
        throw new AgentIdentityError(
          "SCHEMA_INVALID",
          `mcp provider "${name}" has an empty "tools.remember.tool"`
        );
      }
      const rememberArgs: Record<string, string> = {};
      for (const [key, value] of Object.entries(rememberBinding.args ?? {})) {
        // remember bindings understand "$text", "$meta", "$keywords" and
        // "$importance"; any other $-variable is a mistake and is rejected by
        // expandValue.
        rememberArgs[key] =
          value === "$text" ||
          value === "$meta" ||
          value === "$keywords" ||
          value === "$importance"
            ? value
            : expandValue(value, identityDir);
        if (value === "$meta") metaArgKey = key;
      }
      this.#rememberTool = rememberTool;
      this.#rememberArgs = rememberArgs;
      this.#metaArgKey = metaArgKey;
    }
    this.#metaArgKey = metaArgKey;
  }

  info(): Promise<ProviderInfo> {
    const capabilities: ProviderInfo["capabilities"] = this.#rememberTool
      ? ["recall", "remember"]
      : ["recall"];
    return Promise.resolve({
      api: 1,
      capabilities,
      isolation: "per-process-env"
    });
  }

  recall(req: RecallRequest): Promise<MemoryItem[]> {
    if (req.anchor_scope !== undefined && this.#anchorArgKey === undefined) {
      return Promise.reject(
        new AgentIdentityError(
          "ANCHOR_UNSUPPORTED",
          'mcp provider has no "$anchor_scope" recall binding; anchor filtering unsupported'
        )
      );
    }
    const recallArgs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.#bindingArgs)) {
      if (value === "$query") {
        recallArgs[key] = req.query;
      } else if (value === "$limit") {
        recallArgs[key] = req.limit;
      } else if (value === "$anchor_scope") {
        if (req.anchor_scope !== undefined) {
          recallArgs[key] = JSON.stringify(req.anchor_scope);
        }
      } else {
        recallArgs[key] = value;
      }
    }
    return this.#callTool(
      this.#tool,
      recallArgs,
      req.signal,
      req.anchor_scope !== undefined && this.#anchorArgKey !== undefined
        ? { requiredParam: this.#anchorArgKey }
        : undefined
    );
  }

  remember(
    namespace: Namespace,
    item: MemoryItemInput,
    options: RememberOptions
  ): Promise<{ id?: string; warnings?: string[] } | void> {
    void namespace;
    const rememberTool = this.#rememberTool;
    if (rememberTool === undefined) {
      return Promise.reject(
        new AgentIdentityError(
          "PROVIDER_ERROR",
          'mcp provider has no "tools.remember" binding; cannot remember'
        )
      );
    }
    if (typeof item.text !== "string" || item.text.trim().length === 0) {
      return Promise.reject(
        new AgentIdentityError("INVALID_ARGS", "Memory text must not be empty.")
      );
    }
    // v1.5.4: write metadata must never be silently dropped. A caller passing
    // keywords/importance to a provider that cannot bind them is a hard error.
    const boundValues = Object.values(this.#rememberArgs);
    if (item.keywords !== undefined && !boundValues.includes("$keywords")) {
      return Promise.reject(
        new AgentIdentityError(
          "MEMORY_FIELD_UNSUPPORTED",
          "mcp provider 未绑定 $keywords，无法写入 keywords"
        )
      );
    }
    if (item.importance !== undefined && !boundValues.includes("$importance")) {
      return Promise.reject(
        new AgentIdentityError(
          "MEMORY_FIELD_UNSUPPORTED",
          "mcp provider 未绑定 $importance，无法写入 importance"
        )
      );
    }
    const rememberArgs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.#rememberArgs)) {
      rememberArgs[key] =
        value === "$text"
          ? item.text
          : value === "$meta"
            ? JSON.stringify(item.meta ?? {})
            : value === "$keywords"
              ? item.keywords?.join(",")
              : value === "$importance"
                ? item.importance
                : value;
    }
    const metaSent = this.#metaArgKey !== undefined && item.meta !== undefined;
    const requiredFields: Array<{ field: "keywords" | "importance"; argName: string }> = [];
    if (item.keywords !== undefined) {
      const argName = Object.keys(this.#rememberArgs).find((key) => this.#rememberArgs[key] === "$keywords");
      if (argName !== undefined) requiredFields.push({ field: "keywords", argName });
    }
    if (item.importance !== undefined) {
      const argName = Object.keys(this.#rememberArgs).find((key) => this.#rememberArgs[key] === "$importance");
      if (argName !== undefined) requiredFields.push({ field: "importance", argName });
    }
    return this.#callTool(
      rememberTool,
      rememberArgs,
      options.signal,
      {
        ...(metaSent ? { requiredParam: this.#metaArgKey } : {}),
        ...(requiredFields.length > 0 ? { requiredFields } : {}),
      }
    ).then(
      () => ({}),
      (error: unknown) => {
        // Older providers do not accept a meta argument: keep them working,
        // without provenance (anchor filtering will simply find no items).
        if (metaSent && isAgentIdentityError(error) && error.code === "ANCHOR_UNSUPPORTED") {
          const fallbackArgs = { ...rememberArgs };
          delete fallbackArgs[this.#metaArgKey!];
          return this.#callTool(rememberTool, fallbackArgs, options.signal).then(() => ({
            warnings: [
              "provider 不支持 meta 参数，本次 remember 已降级：未写入 session_id，锚点过滤找不到这条记忆",
            ],
          }));
        }
        throw error;
      }
    );
  }

  /**
   * Shared stdio lifecycle for recall and remember: spawn → initialize →
   * notifications/initialized → tools/list → tools/call → clean up. Each call
   * spawns a fresh child and there is no retry.
   */
  #callTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
    signal: AbortSignal,
    options?: {
      requiredParam?: string;
      requiredFields?: Array<{ field: "keywords" | "importance"; argName: string }>;
    }
  ): Promise<MemoryItem[]> {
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
        signal.removeEventListener("abort", onAbort);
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
        signal.removeEventListener("abort", onAbort);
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
        const reason = signal.reason;
        fail(
          reason instanceof AgentIdentityError
            ? reason
            : new AgentIdentityError("PROVIDER_TIMEOUT", "provider call timed out")
        );
      }

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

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

      void (async () => {
        try {
          await send("initialize", {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "wakefile", version: VERSION }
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
          const listedTool = tools.find((tool) => tool && tool.name === toolName);
          if (!listedTool) {
            throw new AgentIdentityError(
              "PROVIDER_ERROR",
              `mcp server does not expose tool "${toolName}"`
            );
          }
          const schema = (listedTool as { inputSchema?: unknown }).inputSchema;
          const props =
            schema !== null &&
            typeof schema === "object" &&
            (schema as { properties?: unknown }).properties !== null &&
            typeof (schema as { properties?: unknown }).properties === "object" &&
            !Array.isArray((schema as { properties?: unknown }).properties)
              ? ((schema as { properties: Record<string, unknown> }).properties)
              : undefined;
          const declares = (name: string): boolean =>
            props !== undefined && Object.prototype.hasOwnProperty.call(props, name);
          if (options?.requiredParam !== undefined && !declares(options.requiredParam)) {
              throw new AgentIdentityError(
                "ANCHOR_UNSUPPORTED",
                `mcp tool "${toolName}" does not declare "${options.requiredParam}" in inputSchema.properties; anchor filtering unsupported`
              );
          }
          for (const required of options?.requiredFields ?? []) {
            if (!declares(required.argName)) {
              throw new AgentIdentityError(
                "MEMORY_FIELD_UNSUPPORTED",
                `mcp tool "${toolName}" does not declare "${required.argName}" in inputSchema.properties; cannot write ${required.field}`
              );
            }
          }

          const result = await send("tools/call", {
            name: toolName,
            arguments: toolArgs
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

          succeed(mapContent(result, toolName));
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
