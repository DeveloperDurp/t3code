// oxlint-disable effecttsgo/global-timers -- The Node socket client owns its response deadline and clears it on every completion path.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect stat follows symlinks; IPC ownership validation requires lstat.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  DesktopAppActivationErrorCode,
  DesktopAppActivationFailure,
  DesktopAppActivationListProjectsSuccess,
  DesktopAppActivationOpenSuccess,
  EnvironmentId,
  type DesktopAppActivationPlatform,
  type DesktopAppActivationRequest,
} from "@t3tools/contracts";
import {
  MACOS_SOCKET_RECLAIM_INTERVAL_MS,
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";

const CLI_RESPONSE_TIMEOUT_MS = 17_000;
const SOCKET_RETRY_MS = 200;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DesktopAppListProjectsResponse = Schema.Union([
  DesktopAppActivationListProjectsSuccess,
  DesktopAppActivationFailure,
]);
const DesktopAppOpenResponse = Schema.Union([
  DesktopAppActivationOpenSuccess,
  DesktopAppActivationFailure,
]);
const decodeListProjectsResponse = Schema.decodeUnknownExit(DesktopAppListProjectsResponse);
const decodeOpenResponse = Schema.decodeUnknownExit(DesktopAppOpenResponse);
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

function decodeResponseForRequest<TRequest extends DesktopAppActivationRequest>(
  request: TRequest,
  value: unknown,
): DesktopAppResponseForRequest<TRequest> | null {
  if (request.type === "list-projects") {
    const decoded = decodeListProjectsResponse(value);
    return Exit.isSuccess(decoded)
      ? (decoded.value as DesktopAppResponseForRequest<TRequest>)
      : null;
  }
  const decoded = decodeOpenResponse(value);
  return Exit.isSuccess(decoded) ? (decoded.value as DesktopAppResponseForRequest<TRequest>) : null;
}

export class DesktopAppUsageError extends Schema.TaggedError<DesktopAppUsageError>()(
  "DesktopAppUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class DesktopAppSshUnsupportedError extends Schema.TaggedError<DesktopAppSshUnsupportedError>()(
  "DesktopAppSshUnsupportedError",
  {},
) {
  override get message(): string {
    return "`t3 app` only controls a desktop app on the same machine. It cannot run over SSH.";
  }
}

export class DesktopAppPlatformUnsupportedError extends Schema.TaggedError<DesktopAppPlatformUnsupportedError>()(
  "DesktopAppPlatformUnsupportedError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `\`t3 app\` is not supported on ${this.platform}.`;
  }
}

export class DesktopAppUnreachableError extends Schema.TaggedError<DesktopAppUnreachableError>()(
  "DesktopAppUnreachableError",
  {
    candidateAddresses: Schema.Array(Schema.String),
    requestId: Schema.String,
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run `t3 app` again. A running T3 Code server is not enough.";
  }
}

export class DesktopAppRequestFailedError extends Schema.TaggedError<DesktopAppRequestFailedError>()(
  "DesktopAppRequestFailedError",
  {
    code: DesktopAppActivationErrorCode,
    requestId: Schema.String,
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const action =
      this.target === "list-projects"
        ? "T3 Code could not list projects"
        : `T3 Code could not open ${this.target}`;
    return `${action} (${this.code}).`;
  }
}

function isDesktopPlatform(platform: NodeJS.Platform): platform is DesktopAppActivationPlatform {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

function formatListedProjects(response: DesktopAppActivationListProjectsSuccess): string {
  if (response.projects.length === 0) {
    return "No projects found.";
  }
  return response.projects
    .map((project) => {
      const tags: string[] = [];
      if (project.pinned) tags.push("pinned");
      if (project.archived) tags.push("archived");
      if (project.autoBalanceAvailable) tags.push("auto-balance");
      const tagText = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      const hosts = project.members
        .map((member) =>
          member.connected ? member.environmentLabel : `${member.environmentLabel} (offline)`,
        )
        .join(", ");
      return `${project.displayName}${tagText} (${hosts})\n  key: ${project.projectKey}\n  path: ${project.workspaceRoot}`;
    })
    .join("\n\n");
}

type DesktopAppResponseForRequest<TRequest extends DesktopAppActivationRequest> = TRequest extends {
  readonly type: "list-projects";
}
  ? typeof DesktopAppListProjectsResponse.Type
  : typeof DesktopAppOpenResponse.Type;

async function sendDesktopAppActivationRequest<TRequest extends DesktopAppActivationRequest>(
  input: {
    readonly address: DesktopAppControlAddress;
    readonly fallbackAddress?: DesktopAppControlAddress;
    readonly platform: DesktopAppActivationPlatform;
    readonly userId: number | undefined;
    readonly request: TRequest;
  },
  retryMs = input.platform === "darwin" ? MACOS_SOCKET_RECLAIM_INTERVAL_MS + SOCKET_RETRY_MS : 0,
): Promise<DesktopAppResponseForRequest<TRequest>> {
  // An older desktop may need one poll to reclaim the socket. Never replay a sent request.
  const unavailable = async (error: Error): Promise<DesktopAppResponseForRequest<TRequest>> => {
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
        | { readonly type: "success"; readonly response: DesktopAppResponseForRequest<TRequest> }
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
      finish({
        type: "failure",
        error: new Error("The desktop app did not respond in time."),
      });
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
      const response = decodeResponseForRequest(input.request, parsed);
      if (response === null) {
        finish({ type: "failure", error: new Error("The desktop app response is invalid.") });
        return;
      }
      if (response.requestId !== input.request.requestId) {
        finish({
          type: "failure",
          error: new Error("The desktop app response did not match this request."),
        });
        return;
      }
      finish({
        type: "success",
        response,
      });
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

const appEnvironment = Config.all({
  t3Home: Config.String("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  sshConnection: Config.String("SSH_CONNECTION").pipe(Config.option),
  sshTty: Config.String("SSH_TTY").pipe(Config.option),
});

const runAppCommand = Effect.fn("cli.app")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly workspaceRoot: Option.Option<string>;
  readonly listProjects: boolean;
  readonly includeArchived: boolean;
  readonly json: boolean;
  readonly projectKey: Option.Option<string>;
  readonly autoBalance: boolean;
  readonly environment: Option.Option<string>;
}) {
  const hasWorkspaceRoot = Option.isSome(flags.workspaceRoot);
  const hasProjectKey = Option.isSome(flags.projectKey);
  const hasEnvironment = Option.isSome(flags.environment);

  if (flags.listProjects) {
    if (hasWorkspaceRoot || hasProjectKey || flags.autoBalance || hasEnvironment) {
      return yield* new DesktopAppUsageError({
        detail:
          "`--list-projects` cannot be combined with a workspace path, `--project-key`, `--auto-balance`, or `--environment`.",
      });
    }
  } else if (flags.includeArchived) {
    return yield* new DesktopAppUsageError({
      detail: "`--include-archived` can only be used with `--list-projects`.",
    });
  }

  if (hasProjectKey && hasWorkspaceRoot) {
    return yield* new DesktopAppUsageError({
      detail: "`--project-key` cannot be combined with a workspace path.",
    });
  }
  if (flags.autoBalance && hasEnvironment) {
    return yield* new DesktopAppUsageError({
      detail: "`--auto-balance` cannot be combined with `--environment`.",
    });
  }
  if ((flags.autoBalance || hasEnvironment) && !hasProjectKey) {
    return yield* new DesktopAppUsageError({
      detail: "`--auto-balance` and `--environment` require `--project-key`.",
    });
  }

  const trimmedProjectKey = Option.isSome(flags.projectKey) ? flags.projectKey.value.trim() : null;
  if (hasProjectKey && (!trimmedProjectKey || trimmedProjectKey.length === 0)) {
    return yield* new DesktopAppUsageError({ detail: "`--project-key` cannot be empty." });
  }
  const trimmedEnvironmentId = Option.isSome(flags.environment)
    ? flags.environment.value.trim()
    : null;
  if (hasEnvironment && (!trimmedEnvironmentId || trimmedEnvironmentId.length === 0)) {
    return yield* new DesktopAppUsageError({ detail: "`--environment` cannot be empty." });
  }

  const environment = yield* appEnvironment;
  const hostPlatform = yield* HostProcess.Platform;
  if (Option.isSome(environment.sshConnection) || Option.isSome(environment.sshTty)) {
    return yield* new DesktopAppSshUnsupportedError({});
  }
  if (!isDesktopPlatform(hostPlatform)) {
    return yield* new DesktopAppPlatformUnsupportedError({ platform: hostPlatform });
  }

  const path = yield* Path.Path;
  const configuredBaseDir = Option.getOrUndefined(flags.baseDir) ?? environment.t3Home;
  const baseDir = yield* resolveBaseDir(configuredBaseDir);
  const allowDevFallback = Option.isNone(flags.baseDir) && !environment.t3Home?.trim();
  const userId = yield* HostProcess.UserId;
  const resolveAddress = (stateSubdirectory: "userdata" | "dev") =>
    resolveDesktopAppControlAddress({
      stateDir: path.join(baseDir, stateSubdirectory),
      platform: hostPlatform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: path.join,
    });
  const random = yield* SecureRandom.SecureRandom;
  const requestId = yield* random.uuidV4();

  const address = resolveAddress("userdata");
  const fallbackAddress = allowDevFallback ? resolveAddress("dev") : undefined;
  const candidateAddresses =
    fallbackAddress === undefined ? [address.address] : [address.address, fallbackAddress.address];

  if (flags.listProjects) {
    const listRequest = {
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId,
      type: "list-projects" as const,
      ...(flags.includeArchived ? { includeArchived: true } : {}),
    };
    const response = yield* Effect.tryPromise({
      try: () =>
        sendDesktopAppActivationRequest({
          address,
          platform: hostPlatform,
          userId,
          ...(fallbackAddress === undefined ? {} : { fallbackAddress }),
          request: listRequest,
        }),
      catch: (cause) =>
        new DesktopAppUnreachableError({
          candidateAddresses,
          requestId,
          target: "list-projects",
          cause,
        }),
    });
    if (!response.ok) {
      return yield* new DesktopAppRequestFailedError({
        code: response.code,
        requestId: response.requestId,
        target: "list-projects",
        cause: response,
      });
    }
    if (flags.json) {
      yield* Console.log(
        yield* encodePrettyJson({
          loadBalancingEnabled: response.loadBalancingEnabled,
          projects: response.projects,
        }),
      );
      return;
    }
    yield* Console.log(formatListedProjects(response));
    return;
  }

  let openRequest: Extract<
    DesktopAppActivationRequest,
    { readonly type: "open-workspace" | "open-project" }
  >;
  let target: string;
  let resolvedWorkspaceRoot: string | null = null;
  if (trimmedProjectKey !== null) {
    target = trimmedProjectKey;
    openRequest = {
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId,
      type: "open-project",
      projectKey: trimmedProjectKey,
      ...(flags.autoBalance
        ? { environmentSelection: "auto" as const }
        : trimmedEnvironmentId !== null
          ? {
              environmentSelection: "manual" as const,
              environmentId: EnvironmentId.make(trimmedEnvironmentId),
            }
          : {}),
    };
  } else {
    const rawWorkspaceRoot =
      Option.getOrUndefined(flags.workspaceRoot) ?? (yield* HostProcess.WorkingDirectory);
    resolvedWorkspaceRoot = path.resolve(yield* expandHomePath(rawWorkspaceRoot));
    target = resolvedWorkspaceRoot;
    openRequest = {
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId,
      type: "open-workspace",
      workspaceRoot: resolvedWorkspaceRoot,
      platform: hostPlatform,
    };
  }

  const response = yield* Effect.tryPromise({
    try: () =>
      sendDesktopAppActivationRequest({
        address,
        platform: hostPlatform,
        userId,
        ...(fallbackAddress === undefined ? {} : { fallbackAddress }),
        request: openRequest,
      }),
    catch: (cause) =>
      new DesktopAppUnreachableError({
        candidateAddresses,
        requestId,
        target,
        cause,
      }),
  });
  if (!response.ok) {
    return yield* new DesktopAppRequestFailedError({
      code: response.code,
      requestId: response.requestId,
      target,
      cause: response,
    });
  }

  if (flags.json) {
    yield* Console.log(
      yield* encodePrettyJson({
        ok: true,
        projectId: response.projectId,
        threadId: response.threadId,
        ...(response.environmentId === undefined ? {} : { environmentId: response.environmentId }),
        ...(response.projectKey === undefined ? {} : { projectKey: response.projectKey }),
        ...(response.environmentSelection === undefined
          ? {}
          : { environmentSelection: response.environmentSelection }),
        ...(resolvedWorkspaceRoot === null ? {} : { workspaceRoot: resolvedWorkspaceRoot }),
      }),
    );
    return;
  }

  if (trimmedProjectKey !== null) {
    if (response.environmentSelection === "auto") {
      yield* Console.log(`Opened ${trimmedProjectKey} in T3 Code (auto-balance).`);
    } else if (trimmedEnvironmentId !== null) {
      yield* Console.log(`Opened ${trimmedProjectKey} in T3 Code on ${trimmedEnvironmentId}.`);
    } else {
      yield* Console.log(`Opened ${trimmedProjectKey} in T3 Code.`);
    }
    return;
  }

  yield* Console.log(`Opened ${resolvedWorkspaceRoot} in T3 Code.`);
});

export const appCommand = Command.make("app", {
  baseDir: baseDirFlag,
  listProjects: Flag.Boolean("list-projects").pipe(
    Flag.withDescription("List grouped projects from the running T3 Code desktop app."),
    Flag.withDefault(false),
  ),
  includeArchived: Flag.Boolean("include-archived").pipe(
    Flag.withDescription("Include archived projects when using `--list-projects`."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
  projectKey: Flag.String("project-key").pipe(
    Flag.withDescription("Open a grouped project by its logical key."),
    Flag.optional,
  ),
  autoBalance: Flag.Boolean("auto-balance").pipe(
    Flag.withDescription("Use T3 Code's native Auto balance when opening `--project-key`."),
    Flag.withDefault(false),
  ),
  environment: Flag.String("environment").pipe(
    Flag.withDescription("Open `--project-key` on a specific connected environment id."),
    Flag.optional,
  ),
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Project directory. Default: current directory."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Control or open a project in the running T3 Code desktop app."),
  Command.withHandler(runAppCommand),
);
