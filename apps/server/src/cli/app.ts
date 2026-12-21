// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Zero-Effect top-level keeps `t3 app` sub-150ms; Effect CLI loads lazily in loadAppCommand.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  DesktopAppActivationErrorCode,
  DesktopAppActivationPlatform,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  MACOS_SOCKET_RECLAIM_INTERVAL_MS,
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";

type AppFlags = Partial<
  Record<"listProjects" | "includeArchived" | "json" | "autoBalance", boolean | undefined> &
    Record<"baseDir" | "workspaceRoot" | "projectKey" | "environment", string | undefined>
>;
type ListRes = Extract<DesktopAppActivationResponse, { readonly type: "list-projects" }>;
type OpenRes = Exclude<Extract<DesktopAppActivationResponse, { readonly ok: true }>, ListRes>;

const CLI_RESPONSE_TIMEOUT_MS = 17_000;
const SOCKET_RETRY_MS = 200;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ERR_CODE =
  /^(invalid-request|renderer-unavailable|environment-unavailable|platform-mismatch|project-not-found|auto-balance-unavailable|project-create-failed|thread-open-failed|request-timeout|internal-error)$/;
const ne = (v: unknown) => typeof v === "string" && v.trim() !== "";
const isDesktopPlatform = (p: NodeJS.Platform): p is DesktopAppActivationPlatform =>
  p === "darwin" || p === "linux" || p === "win32";

function decodeWire(
  req: DesktopAppActivationRequest,
  raw: unknown,
): DesktopAppActivationResponse | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1 || typeof r.ok !== "boolean" || !ne(r.requestId)) return null;
  if (!r.ok) {
    if (!ERR_CODE.test(String(r.code)) || !ne(r.message)) return null;
    const [requestId, message] = [String(r.requestId).trim(), String(r.message).trim()];
    return {
      version: 1,
      requestId,
      ok: false,
      code: r.code as DesktopAppActivationErrorCode,
      message,
    };
  }
  if (req.type !== "list-projects") {
    return !("type" in r && r.type !== undefined) && ne(r.projectId) && ne(r.threadId)
      ? (r as unknown as OpenRes)
      : null;
  }
  const ok =
    r.type === "list-projects" &&
    typeof r.loadBalancingEnabled === "boolean" &&
    Array.isArray(r.projects) &&
    r.projects.every(
      (g: Record<string, unknown>) =>
        g &&
        ne(g.projectKey) &&
        ne(g.displayName) &&
        ne(g.workspaceRoot) &&
        Array.isArray(g.members) &&
        g.members.every(
          (m: Record<string, unknown>) =>
            m &&
            ne(m.environmentId) &&
            ne(m.environmentLabel) &&
            ne(m.projectId) &&
            ne(m.workspaceRoot),
        ),
    );
  return ok ? (r as unknown as ListRes) : null;
}

async function sendDesktopAppActivationRequest(
  input: {
    readonly address: DesktopAppControlAddress;
    readonly fallbackAddress?: DesktopAppControlAddress;
    readonly platform: DesktopAppActivationPlatform;
    readonly userId: number | undefined;
    readonly request: DesktopAppActivationRequest;
  },
  retryMs = input.platform === "darwin" ? MACOS_SOCKET_RECLAIM_INTERVAL_MS + SOCKET_RETRY_MS : 0,
): Promise<DesktopAppActivationResponse> {
  // An older desktop may need one poll to reclaim the socket. Never replay a sent request.
  const unavailable = async (error: Error) => {
    if (retryMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, SOCKET_RETRY_MS));
      return sendDesktopAppActivationRequest(input, retryMs - SOCKET_RETRY_MS);
    }
    const { fallbackAddress, platform, userId, request } = input;
    if (fallbackAddress === undefined) throw error;
    return sendDesktopAppActivationRequest(
      { address: fallbackAddress, platform, userId, request },
      0,
    );
  };
  if (input.address.directory !== null) {
    let stat;
    try {
      stat = await NodeFSP.lstat(input.address.directory);
    } catch (error) {
      if (retryMs > 0 && error instanceof Error && "code" in error && error.code === "ENOENT") {
        return unavailable(error);
      }
      throw error;
    }
    if (
      !stat.isDirectory() ||
      input.userId === undefined ||
      stat.uid !== input.userId ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error("The desktop app socket directory is not private or owned by this user.");
    }
  }
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(input.address.address);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    let connected = false;

    const finish = (
      result:
        | { readonly type: "success"; readonly response: DesktopAppActivationResponse }
        | { readonly type: "failure"; readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (result.type === "success") resolve(result.response);
      else reject(result.error);
    };

    const timeout = setTimeout(() => {
      finish({ type: "failure", error: new Error("The desktop app did not respond in time.") });
    }, CLI_RESPONSE_TIMEOUT_MS);

    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(input.request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_RESPONSE_BYTES) {
        finish({ type: "failure", error: new Error("The desktop app response is too large.") });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        finish({
          type: "failure",
          error: new Error("The desktop app response is not valid JSON."),
        });
        return;
      }
      const decoded = decodeWire(input.request, parsed);
      if (decoded === null || decoded.requestId !== input.request.requestId) {
        finish({ type: "failure", error: new Error("The desktop app response is invalid.") });
        return;
      }
      finish({ type: "success", response: decoded });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!settled && !connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        resolve(unavailable(error));
        return;
      }
      finish({ type: "failure", error });
    });
    socket.once("end", () => {
      finish({ type: "failure", error: new Error("The desktop app closed the connection.") });
    });
  });
}

async function executeApp(
  f: AppFlags,
  c: {
    home: string;
    cwd: string;
    envHome?: string | undefined;
    isSsh: boolean;
    platform: NodeJS.Platform;
    uid?: number | undefined;
    reqId: string;
  },
): Promise<string | { tag: string; message: string; extra?: Record<string, unknown> }> {
  const bad = (detail: string) => ({
    tag: "DesktopAppUsageError",
    message: detail,
    extra: { detail },
  });
  const p = f.workspaceRoot !== undefined;
  const k = f.projectKey !== undefined;
  const e = f.environment !== undefined;
  if (f.listProjects && (p || k || f.autoBalance || e))
    return bad("`--list-projects` cannot be combined with target flags.");
  if (!f.listProjects && f.includeArchived)
    return bad("`--include-archived` requires `--list-projects`.");
  if (k && p) return bad("`--project-key` cannot be combined with a workspace path.");
  if (f.autoBalance && e) return bad("`--auto-balance` cannot be combined with `--environment`.");
  if ((f.autoBalance || e) && !k)
    return bad("`--auto-balance` and `--environment` require `--project-key`.");
  if (k && !f.projectKey?.trim()) return bad("`--project-key` cannot be empty.");
  if (e && !f.environment?.trim()) return bad("`--environment` cannot be empty.");
  if (c.isSsh)
    return { tag: "DesktopAppSshUnsupportedError", message: "`t3 app` cannot run over SSH." };
  const { platform, uid: userId, reqId: requestId } = c;
  if (!isDesktopPlatform(platform))
    return {
      tag: "DesktopAppPlatformUnsupportedError",
      message: `\`t3 app\` is unsupported on ${platform}.`,
      extra: { platform },
    };

  const expand = (s: string) =>
    s === "~" ? c.home : /^~[/\\]/.test(s) ? NodePath.join(c.home, s.slice(2)) : s;
  const home = (f.baseDir ?? c.envHome)?.trim();
  const baseDir = NodePath.resolve(home ? expand(home) : NodePath.join(c.home, ".t3"));
  const addr = (sub: "userdata" | "dev") =>
    resolveDesktopAppControlAddress({
      stateDir: NodePath.join(baseDir, sub),
      platform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: NodePath.join,
    });
  const address = addr("userdata");
  const fallback = f.baseDir === undefined && !c.envHome?.trim() ? addr("dev") : undefined;
  const key = f.projectKey?.trim() ?? null;
  const env = f.environment?.trim() ?? null;
  const ws = !f.listProjects && !key ? NodePath.resolve(expand(f.workspaceRoot ?? c.cwd)) : null;
  const target = f.listProjects ? "list-projects" : (key ?? ws!);
  const sel = f.autoBalance
    ? { environmentSelection: "auto" as const }
    : env
      ? { environmentSelection: "manual" as const, environmentId: env as EnvironmentId }
      : {};
  const request: DesktopAppActivationRequest = f.listProjects
    ? {
        version: 1,
        requestId,
        type: "list-projects",
        ...(f.includeArchived && { includeArchived: true }),
      }
    : key !== null
      ? { version: 1, requestId, type: "open-project", projectKey: key, ...sel }
      : { version: 1, requestId, type: "open-workspace", workspaceRoot: ws!, platform };
  let res: DesktopAppActivationResponse;
  try {
    res = await sendDesktopAppActivationRequest({
      address,
      platform,
      userId,
      ...(fallback && { fallbackAddress: fallback }),
      request,
    });
  } catch (cause) {
    const candidateAddresses = fallback ? [address.address, fallback.address] : [address.address];
    return {
      tag: "DesktopAppUnreachableError",
      message:
        "Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run `t3 app` again. A running T3 Code server is not enough.",
      extra: { candidateAddresses, requestId, workspaceRoot: target, cause },
    };
  }
  if (!res.ok)
    return {
      tag: "DesktopAppRequestFailedError",
      message: `T3 Code could not ${target === "list-projects" ? "list projects" : `open ${target}`} (${res.code}).`,
      extra: { code: res.code, requestId, workspaceRoot: target, cause: res },
    };
  if ("type" in res) {
    if (f.json)
      return JSON.stringify(
        { loadBalancingEnabled: res.loadBalancingEnabled, projects: res.projects },
        null,
        2,
      );
    return (
      res.projects
        .map((g) => {
          const t = [
            g.pinned && "pinned",
            g.archived && "archived",
            g.autoBalanceAvailable && "auto-balance",
          ].filter(Boolean);
          const h = g.members
            .map((m) => (m.connected ? m.environmentLabel : `${m.environmentLabel} (offline)`))
            .join(", ");
          return `${g.displayName}${t.length ? ` [${t.join(", ")}]` : ""} (${h})\n  key: ${g.projectKey}\n  path: ${g.workspaceRoot}`;
        })
        .join("\n\n") || "No projects found."
    );
  }
  if (f.json)
    return JSON.stringify(
      { ...res, version: undefined, requestId: undefined, ...(ws && { workspaceRoot: ws }) },
      null,
      2,
    );
  const suffix =
    key === null
      ? ""
      : res.environmentSelection === "auto"
        ? " (auto-balance)"
        : env
          ? ` on ${env}`
          : "";
  return `Opened ${key ?? ws} in T3 Code${suffix}.`;
}

/** Handles `t3 app` without loading Effect CLI / contracts; returns false for `--help` etc. */
export async function tryRunAppCliFastPath(argv: ReadonlyArray<string>): Promise<boolean> {
  const f: Record<string, string | boolean | undefined> = {};
  for (let i = 0, rest = false; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!rest && a === "--") rest = true;
    else if (!rest && a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = (eq < 0 ? a.slice(2) : a.slice(2, eq)).replace(/-([a-z])/g, (_, c: string) =>
        c.toUpperCase(),
      );
      const val = eq < 0 ? undefined : a.slice(eq + 1);
      if (/^(listProjects|includeArchived|json|autoBalance)$/.test(k)) {
        if (val !== undefined && val !== "true" && val !== "false") return false;
        f[k] = val !== "false";
      } else if (/^(baseDir|projectKey|environment)$/.test(k)) {
        if ((f[k] = val ?? argv[++i]) === undefined) return false;
      } else return false;
    } else if (!rest && a.startsWith("-")) return false;
    else if (f.workspaceRoot === undefined) f.workspaceRoot = a;
    else return false;
  }
  const res = await executeApp(f as AppFlags, {
    home: NodeOS.homedir(),
    cwd: process.cwd(),
    envHome: process.env.T3CODE_HOME,
    isSsh: process.env.SSH_CONNECTION !== undefined || process.env.SSH_TTY !== undefined,
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    reqId: NodeCrypto.randomUUID(),
  });
  if (typeof res === "string") process.stdout.write(`${res}\n`);
  else {
    process.stderr.write(`${res.tag}: ${res.message}\n`);
    process.exitCode = 1;
  }
  return true;
}

export async function loadAppCommand() {
  const [fx, { SecureRandom }, HP, cli, cfg] = await Promise.all([
    import("effect"),
    import("effect/crypto/SecureRandom"),
    import("@t3tools/shared/HostProcess"),
    import("effect/cli"),
    import("./config.ts"),
  ]);
  const bool = (n: string, d: string) =>
    cli.Flag.Boolean(n).pipe(cli.Flag.withDescription(d), cli.Flag.withDefault(false));
  const str = (n: string, d: string) =>
    cli.Flag.String(n).pipe(cli.Flag.withDescription(d), cli.Flag.optional);
  const envOpt = (k: string) => fx.Config.String(k).pipe(fx.Config.option);
  return cli.Command.make("app", {
    baseDir: cfg.baseDirFlag,
    listProjects: bool("list-projects", "List grouped projects."),
    includeArchived: bool("include-archived", "Include archived projects."),
    json: bool("json", "Emit JSON output."),
    projectKey: str("project-key", "Open grouped project by key."),
    autoBalance: bool("auto-balance", "Auto-balance (returns initial checkout)."),
    environment: str("environment", "Target connected environment id."),
    workspaceRoot: cli.Argument.String("path").pipe(
      cli.Argument.withDescription("Project directory."),
      cli.Argument.optional,
    ),
  }).pipe(
    cli.Command.withDescription("Open a project in the running T3 Code desktop app."),
    cli.Command.withHandler(
      fx.Effect.fn("cli.app")(function* (raw) {
        const opt = fx.Option.getOrUndefined;
        const flags: AppFlags = {
          ...raw,
          baseDir: opt(raw.baseDir),
          workspaceRoot: opt(raw.workspaceRoot),
          projectKey: opt(raw.projectKey),
          environment: opt(raw.environment),
        };
        const ctx = {
          home: yield* HP.HomeDirectory,
          cwd: yield* HP.WorkingDirectory,
          envHome: opt(yield* envOpt("T3CODE_HOME")),
          isSsh:
            fx.Option.isSome(yield* envOpt("SSH_CONNECTION")) ||
            fx.Option.isSome(yield* envOpt("SSH_TTY")),
          platform: yield* HP.Platform,
          uid: yield* HP.UserId,
          reqId: yield* (yield* SecureRandom).uuidV4(),
        };
        const res = yield* fx.Effect.promise(() => executeApp(flags, ctx));
        if (typeof res === "string") return yield* fx.Console.log(res);
        return yield* Object.assign(
          new (fx.Data.TaggedError(res.tag)<Record<string, unknown>>)(res.extra ?? {}),
          { message: res.message },
        );
      }),
    ),
  );
}
