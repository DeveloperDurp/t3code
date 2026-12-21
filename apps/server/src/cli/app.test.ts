// oxlint-disable effecttsgo/node-builtin-import -- The integration fixture binds the same platform socket or named pipe as the CLI.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { DesktopAppActivationRequest } from "@t3tools/contracts";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect } from "vite-plus/test";

import { runCliWith } from "../binCli.ts";

// Node reads this variable itself, so the test must set the real process environment.
const setProcessEnv = (name: string, value: string) => {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
};

const runCli = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const pathExists = (path: string) =>
  Effect.promise(() =>
    NodeFSP.stat(path).then(
      () => true,
      () => false,
    ),
  );

async function startFakeDesktop(input: {
  readonly baseDir: string;
  readonly stateSubdirectory?: "userdata" | "dev";
  readonly platform: NodeJS.Platform;
  readonly userId: number | undefined;
  readonly reply?: (request: DesktopAppActivationRequest) => unknown;
}) {
  const target = resolveDesktopAppControlAddress({
    stateDir: NodePath.join(input.baseDir, input.stateSubdirectory ?? "userdata"),
    platform: input.platform,
    tempDir: NodeOS.tmpdir(),
    userId: input.userId,
    joinPath: NodePath.join,
  });
  if (target.directory !== null) {
    await NodeFSP.mkdir(target.directory, { recursive: true, mode: 0o700 });
    await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  const received: DesktopAppActivationRequest[] = [];
  const server = NodeNet.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const request = JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationRequest;
      received.push(request);
      const response = input.reply
        ? input.reply(request)
        : {
            version: 1,
            requestId: request.requestId,
            ok: true,
            projectId: "project-1",
            threadId: `thread-${received.length}`,
          };
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(target.address, resolve);
  });

  return {
    directory: target.directory,
    received,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (target.directory !== null) {
        await NodeFSP.unlink(target.address).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
  };
}

const fakeDesktop = Effect.fn(function* (
  input: Omit<Parameters<typeof startFakeDesktop>[0], "platform" | "userId">,
) {
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  return yield* Effect.acquireRelease(
    Effect.promise(() => startFakeDesktop({ ...input, platform, userId })),
    (server) => Effect.promise(() => server.close()),
  );
});

const withTempDirectory = <A, E, R>(
  prefix: string,
  use: (root: string) => Effect.Effect<A, E, R>,
  tempDir = NodeOS.tmpdir(),
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(tempDir, prefix))),
    use,
    (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
  );

describe("t3 server command safety", () => {
  it.effect("rejects unknown command words without creating a home or project", () =>
    withTempDirectory("t3-cli-unknown-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "home");
        for (const word of [
          "account",
          "login",
          "clients",
          "conenct",
          "package.json",
          "C:new-project",
        ]) {
          const error = yield* runCli([word, "--base-dir", baseDir]).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.flip,
          );
          expect(String(error)).toContain(`Unknown command "${word}"`);
          expect(yield* pathExists(word)).toBe(word === "package.json");
          expect(yield* pathExists(baseDir)).toBe(false);
        }
      }),
    ),
  );
});

describe("t3 app", () => {
  it.live.each(["permissions", "owner", "symlink", "missing owner"] as const)(
    "rejects unsafe %s on the socket directory before sending",
    (unsafe) =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        yield* withTempDirectory(
          "t3-app-unsafe-",
          (root) =>
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => setProcessEnv("TMPDIR", root)),
                (restore) => Effect.sync(restore),
              );
              const baseDir = NodePath.join(root, ".t3");
              const userId = yield* HostProcess.UserId;
              assert(userId !== undefined);
              const expectedUserId =
                unsafe === "missing owner" ? undefined : unsafe === "owner" ? userId + 1 : userId;
              const desktop = yield* fakeDesktop({ baseDir }).pipe(
                Effect.provideService(HostProcess.UserId, expectedUserId),
              );
              const directory = desktop.directory;
              assert(directory !== null);
              if (unsafe === "permissions") {
                yield* Effect.promise(() => NodeFSP.chmod(directory, 0o755));
              } else if (unsafe === "symlink") {
                const moved = NodePath.join(root, "moved");
                yield* Effect.promise(() => NodeFSP.rename(directory, moved));
                yield* Effect.promise(() => NodeFSP.symlink(moved, directory));
              }
              const result = yield* runCli(["app"]).pipe(
                Effect.provideService(HostProcess.HomeDirectory, root),
                Effect.provideService(HostProcess.UserId, expectedUserId),
                Effect.result,
              );
              expect(desktop.received).toEqual([]);
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "DesktopAppUnreachableError" },
              });
            }).pipe(Effect.scoped),
          "/tmp",
        );
      }),
  );

  it.effect("uses T3CODE_HOME or --base-dir and sends the default or explicit path", () =>
    withTempDirectory("t3-app-command-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const explicitPath = NodePath.join(root, "project");
        const platform = yield* HostProcess.Platform;
        const workingDirectory = yield* HostProcess.WorkingDirectory;
        const desktop = yield* fakeDesktop({ baseDir });

        yield* runCli(["app"], { T3CODE_HOME: baseDir });
        yield* runCli(["app", explicitPath, "--base-dir", baseDir]);

        const workspaceRequests = desktop.received.filter(
          (request) => request.type === "open-workspace",
        );
        expect(workspaceRequests.map((request) => request.workspaceRoot)).toEqual([
          workingDirectory,
          explicitPath,
        ]);
        expect(workspaceRequests.every((request) => request.platform === platform)).toBe(true);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("lists projects and opens by project key with auto-balance or environment", () =>
    withTempDirectory("t3-app-projects-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        const desktop = yield* fakeDesktop({
          baseDir,
          reply: (request) => {
            if (request.type === "list-projects") {
              return {
                version: 1,
                requestId: request.requestId,
                ok: true,
                type: "list-projects",
                loadBalancingEnabled: true,
                projects: [
                  {
                    projectKey: "repo:gitlab.com/durfy/apps/durpdeploy",
                    displayName: "durpdeploy",
                    workspaceRoot: "/remote/durpdeploy",
                    environmentPresence: "mixed",
                    pinned: true,
                    archived: false,
                    isScratch: false,
                    autoBalanceAvailable: true,
                    members: [
                      {
                        environmentId: "env-local",
                        environmentLabel: "Desktop",
                        projectId: "proj-local",
                        workspaceRoot: "/local/durpdeploy",
                        isPrimary: true,
                        isLocal: true,
                        connected: true,
                        archived: false,
                      },
                      {
                        environmentId: "env-remote",
                        environmentLabel: "Server 1",
                        projectId: "proj-remote",
                        workspaceRoot: "/remote/durpdeploy",
                        isPrimary: false,
                        isLocal: false,
                        connected: true,
                        archived: false,
                      },
                    ],
                  },
                ],
              };
            }
            return {
              version: 1,
              requestId: request.requestId,
              ok: true,
              projectId: "proj-remote",
              threadId: "thread-1",
              environmentId:
                request.type === "open-project"
                  ? (request.environmentId ?? "env-remote")
                  : undefined,
              projectKey: request.type === "open-project" ? request.projectKey : undefined,
              environmentSelection:
                request.type === "open-project" ? request.environmentSelection : undefined,
            };
          },
        });

        yield* runCli(["app", "--list-projects", "--json", "--base-dir", baseDir]);
        yield* runCli(["app", "--list-projects", "--include-archived", "--base-dir", baseDir]);
        yield* runCli([
          "app",
          "--project-key",
          "repo:gitlab.com/durfy/apps/durpdeploy",
          "--auto-balance",
          "--base-dir",
          baseDir,
        ]);
        yield* runCli([
          "app",
          "--project-key",
          "repo:gitlab.com/durfy/apps/durpdeploy",
          "--environment",
          "env-remote",
          "--base-dir",
          baseDir,
        ]);

        expect(desktop.received).toMatchObject([
          { type: "list-projects" },
          { type: "list-projects", includeArchived: true },
          {
            type: "open-project",
            projectKey: "repo:gitlab.com/durfy/apps/durpdeploy",
            environmentSelection: "auto",
          },
          {
            type: "open-project",
            projectKey: "repo:gitlab.com/durfy/apps/durpdeploy",
            environmentSelection: "manual",
            environmentId: "env-remote",
          },
        ]);
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("rejects invalid flag combinations before contacting the desktop app", () =>
    Effect.gen(function* () {
      for (const args of [
        ["app", "--list-projects", "--project-key", "repo:a"],
        ["app", "--list-projects", "/tmp/project"],
        ["app", "--include-archived"],
        ["app", "--project-key", "repo:a", "/tmp/project"],
        ["app", "--project-key", "repo:a", "--auto-balance", "--environment", "env-1"],
        ["app", "--auto-balance"],
        ["app", "--environment", "env-1"],
      ]) {
        const result = yield* runCli(args).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DesktopAppUsageError" },
        });
      }
    }),
  );

  it.effect("rejects a success response whose shape does not match the requested operation", () =>
    withTempDirectory("t3-app-mismatch-test-", (root) =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(root, "t3-home");
        yield* fakeDesktop({
          baseDir,
          reply: (request) =>
            request.type === "list-projects"
              ? {
                  version: 1,
                  requestId: request.requestId,
                  ok: true,
                  projectId: "proj-1",
                  threadId: "thread-1",
                }
              : {
                  version: 1,
                  requestId: request.requestId,
                  ok: true,
                  type: "list-projects",
                  loadBalancingEnabled: true,
                  projects: [],
                },
        });

        const listResult = yield* runCli(["app", "--list-projects", "--base-dir", baseDir]).pipe(
          Effect.result,
        );
        const openResult = yield* runCli([
          "app",
          "--project-key",
          "repo:a",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.result);

        expect(listResult).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DesktopAppUnreachableError" },
        });
        expect(openResult).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "DesktopAppUnreachableError" },
        });
      }).pipe(Effect.scoped),
    ),
  );
});
