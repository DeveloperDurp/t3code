import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type DesktopAppActivationProjectGroup,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  handleDesktopAppActivationRequest,
  orderGroupMembersByDefaultCheckout,
  type DesktopAppActivationDependencies,
} from "./desktopAppActivation";
import { selectLogicalProjectEnvironmentProjects } from "./hooks/useLogicalProjectEnvironments";

const environmentId = EnvironmentId.make("primary");
const remoteEnvA = EnvironmentId.make("remote-a");
const remoteEnvB = EnvironmentId.make("remote-b");
const existingProjectId = ProjectId.make("project-existing");
const createdProjectId = ProjectId.make("project-created");
const remoteProjectA = ProjectId.make("project-remote-a");
const remoteProjectB = ProjectId.make("project-remote-b");
const threadId = ThreadId.make("thread-1");
const request = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
} as const;

const sharedProjectGroup: DesktopAppActivationProjectGroup = {
  projectKey: "repo:gitlab.com/durfy/apps/durpdeploy",
  displayName: "durpdeploy",
  workspaceRoot: "/remote/durpdeploy",
  environmentPresence: "remote-only",
  pinned: true,
  archived: false,
  isScratch: false,
  autoBalanceAvailable: true,
  members: [
    {
      environmentId: remoteEnvA,
      environmentLabel: "Server A",
      projectId: remoteProjectA,
      workspaceRoot: "/srv-a/durpdeploy",
      isPrimary: false,
      isLocal: false,
      connected: false,
      archived: false,
    },
    {
      environmentId: remoteEnvB,
      environmentLabel: "Server B",
      projectId: remoteProjectB,
      workspaceRoot: "/srv-b/durpdeploy",
      isPrimary: false,
      isLocal: false,
      connected: true,
      archived: false,
    },
  ],
};

const singleRemoteGroup: DesktopAppActivationProjectGroup = {
  projectKey: "repo:gitlab.com/durfy/solo",
  displayName: "solo",
  workspaceRoot: "/remote/solo",
  environmentPresence: "remote-only",
  pinned: false,
  archived: false,
  isScratch: false,
  autoBalanceAvailable: false,
  members: [
    {
      environmentId: remoteEnvA,
      environmentLabel: "Server A",
      projectId: remoteProjectA,
      workspaceRoot: "/srv-a/solo",
      isPrimary: false,
      isLocal: false,
      connected: true,
      archived: false,
    },
  ],
};

function dependencies(
  overrides: Partial<DesktopAppActivationDependencies> = {},
): DesktopAppActivationDependencies {
  return {
    getTarget: () => ({ environmentId, platform: "linux" }),
    findProject: () => ({
      id: existingProjectId,
      environmentId,
      workspaceRoot: request.workspaceRoot,
    }),
    createProject: vi.fn(async () => createdProjectId),
    waitForProject: vi.fn(async () => undefined),
    openThread: vi.fn(async () => ({ threadId })),
    listProjects: vi.fn(() => ({
      loadBalancingEnabled: true,
      projects: [sharedProjectGroup, singleRemoteGroup],
    })),
    ...overrides,
  };
}

describe("desktop app activation", () => {
  it("waits for a created project before it opens the thread", async () => {
    const order: string[] = [];
    const deps = dependencies({
      findProject: () => null,
      createProject: vi.fn(async () => {
        order.push("create");
        return createdProjectId;
      }),
      waitForProject: vi.fn(async () => {
        order.push("project-event");
      }),
      openThread: vi.fn(async () => {
        order.push("open-thread");
        return { threadId };
      }),
    });

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(order).toEqual(["create", "project-event", "open-thread"]);
    expect(response).toMatchObject({ ok: true, projectId: createdProjectId });
  });

  it("waits for the local target before failing open-workspace", async () => {
    let targetReady = false;
    const waitForLocalTarget = vi.fn(async () => {
      targetReady = true;
    });
    const deps = dependencies({
      getTarget: () => (targetReady ? { environmentId, platform: "linux" } : null),
      waitForLocalTarget,
    });

    const response = await handleDesktopAppActivationRequest(request, deps);

    expect(waitForLocalTarget).toHaveBeenCalledOnce();
    expect(response).toMatchObject({ ok: true, projectId: existingProjectId });
  });

  it("lists projects without requiring a connected local environment", async () => {
    const listProjects = vi.fn(() => ({
      loadBalancingEnabled: true,
      projects: [sharedProjectGroup],
    }));
    const deps = dependencies({
      getTarget: () => null,
      listProjects,
    });

    const response = await handleDesktopAppActivationRequest(
      { version: 1, requestId: "req-list", type: "list-projects" },
      deps,
    );

    expect(listProjects).toHaveBeenCalledWith({ includeArchived: false });
    expect(response).toEqual({
      version: 1,
      requestId: "req-list",
      ok: true,
      type: "list-projects",
      loadBalancingEnabled: true,
      projects: [sharedProjectGroup],
    });
  });

  it("opens a shared project with native auto-balance on a connected member", async () => {
    const openThread = vi.fn(async () => ({ threadId }));
    const deps = dependencies({ getTarget: () => null, openThread });

    const response = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-auto",
        type: "open-project",
        projectKey: sharedProjectGroup.projectKey,
        environmentSelection: "auto",
      },
      deps,
    );

    expect(openThread).toHaveBeenCalledWith(
      { environmentId: remoteEnvB, projectId: remoteProjectB },
      { environmentSelection: "auto", loadBalancedEnvironmentId: null },
    );
    expect(response).toEqual({
      version: 1,
      requestId: "req-auto",
      ok: true,
      projectId: remoteProjectB,
      threadId,
      environmentId: remoteEnvB,
      projectKey: sharedProjectGroup.projectKey,
      environmentSelection: "auto",
    });
  });

  it("does not mutate when cancelled while waiting for the local target", async () => {
    const controller = new AbortController();
    const createProject = vi.fn(async () => createdProjectId);
    const openThread = vi.fn(async () => ({ threadId }));
    const deps = dependencies({
      getTarget: () => null,
      createProject,
      openThread,
      waitForLocalTarget: async (signal) => {
        controller.abort();
        expect(signal?.aborted).toBe(true);
      },
    });

    const response = await handleDesktopAppActivationRequest(request, deps, controller.signal);

    expect(response).toMatchObject({ ok: false, code: "renderer-unavailable" });
    expect(createProject).not.toHaveBeenCalled();
    expect(openThread).not.toHaveBeenCalled();
  });

  it("opens a project on an explicit connected remote environment in manual mode", async () => {
    const openThread = vi.fn(async () => ({ threadId }));
    const deps = dependencies({ getTarget: () => null, openThread });

    const response = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-manual",
        type: "open-project",
        projectKey: sharedProjectGroup.projectKey,
        environmentSelection: "manual",
        environmentId: remoteEnvB,
      },
      deps,
    );

    expect(openThread).toHaveBeenCalledWith(
      { environmentId: remoteEnvB, projectId: remoteProjectB },
      { environmentSelection: "manual", loadBalancedEnvironmentId: null },
    );
    expect(response).toMatchObject({
      ok: true,
      projectId: remoteProjectB,
      environmentId: remoteEnvB,
      environmentSelection: "manual",
    });
  });

  it("rejects opening on an explicit disconnected remote environment", async () => {
    const openThread = vi.fn(async () => ({ threadId }));
    const deps = dependencies({ getTarget: () => null, openThread });

    const response = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-offline",
        type: "open-project",
        projectKey: sharedProjectGroup.projectKey,
        environmentSelection: "manual",
        environmentId: remoteEnvA,
      },
      deps,
    );

    expect(openThread).not.toHaveBeenCalled();
    expect(response).toMatchObject({ ok: false, code: "environment-unavailable" });
  });

  it("rejects auto-balance when disabled or unavailable on the project", async () => {
    const disabledResponse = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-disabled",
        type: "open-project",
        projectKey: sharedProjectGroup.projectKey,
        environmentSelection: "auto",
      },
      dependencies({
        listProjects: () => ({ loadBalancingEnabled: false, projects: [sharedProjectGroup] }),
      }),
    );
    expect(disabledResponse).toMatchObject({ ok: false, code: "auto-balance-unavailable" });

    const singleResponse = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-single",
        type: "open-project",
        projectKey: singleRemoteGroup.projectKey,
        environmentSelection: "auto",
      },
      dependencies(),
    );
    expect(singleResponse).toMatchObject({ ok: false, code: "auto-balance-unavailable" });
  });

  it("returns project-not-found or environment-unavailable for missing targets", async () => {
    const missingProject = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-missing",
        type: "open-project",
        projectKey: "repo:missing",
      },
      dependencies(),
    );
    expect(missingProject).toMatchObject({ ok: false, code: "project-not-found" });

    const missingEnv = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-missing-env",
        type: "open-project",
        projectKey: singleRemoteGroup.projectKey,
        environmentSelection: "manual",
        environmentId: remoteEnvB,
      },
      dependencies(),
    );
    expect(missingEnv).toMatchObject({ ok: false, code: "environment-unavailable" });
  });

  it("orders each environment's repository root ahead of nested checkouts", () => {
    const repoIdentity = {
      canonicalKey: "gitlab.com/durfy/apps/durpdeploy",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/durfy/apps/durpdeploy.git",
      },
      provider: SourceControlProviderKind.make("gitlab"),
      owner: "durfy/apps",
      name: "durpdeploy",
      displayName: "durpdeploy",
    };
    const nestedId = ProjectId.make("project-nested");
    const rootId = ProjectId.make("project-root");
    const otherEnvRootId = ProjectId.make("project-other-root");

    const ordered = orderGroupMembersByDefaultCheckout(
      [
        {
          id: nestedId,
          environmentId: remoteEnvA,
          workspaceRoot: "/srv-a/durpdeploy/packages/api",
          repositoryIdentity: { ...repoIdentity, rootPath: "/srv-a/durpdeploy" },
          archivedAt: null,
        },
        {
          id: rootId,
          environmentId: remoteEnvA,
          workspaceRoot: "/srv-a/durpdeploy",
          repositoryIdentity: { ...repoIdentity, rootPath: "/srv-a/durpdeploy" },
          archivedAt: null,
        },
        {
          id: otherEnvRootId,
          environmentId: remoteEnvB,
          workspaceRoot: "/srv-b/durpdeploy",
          repositoryIdentity: { ...repoIdentity, rootPath: "/srv-b/durpdeploy" },
          archivedAt: null,
        },
      ],
      remoteEnvB,
    );

    expect(ordered.map((member) => member.id)).toEqual([otherEnvRootId, rootId, nestedId]);
  });

  it("isolates local workspace readiness from catalog readiness and respects catalog abort and timeout", async () => {
    const waitForCatalogReady = vi.fn(async () => true);
    const localResponse = await handleDesktopAppActivationRequest(
      request,
      dependencies({ waitForCatalogReady }),
    );
    expect(localResponse).toMatchObject({ ok: true, projectId: existingProjectId });
    expect(waitForCatalogReady).not.toHaveBeenCalled();

    const controller = new AbortController();
    const listProjects = vi.fn(() => ({ loadBalancingEnabled: true, projects: [] }));
    const abortedCatalogResponse = await handleDesktopAppActivationRequest(
      { version: 1, requestId: "req-catalog-abort", type: "list-projects" },
      dependencies({
        listProjects,
        waitForCatalogReady: async () => {
          controller.abort();
          return false;
        },
      }),
      controller.signal,
    );
    expect(abortedCatalogResponse).toMatchObject({ ok: false, code: "renderer-unavailable" });
    expect(listProjects).not.toHaveBeenCalled();

    const timedOutCatalogResponse = await handleDesktopAppActivationRequest(
      { version: 1, requestId: "req-catalog-timeout", type: "list-projects" },
      dependencies({
        listProjects,
        waitForCatalogReady: async () => false,
      }),
    );
    expect(timedOutCatalogResponse).toMatchObject({ ok: false, code: "request-timeout" });
    expect(listProjects).not.toHaveBeenCalled();
  });

  it("returns fixed failure messages without leaking raw exception text", async () => {
    const listFailure = await handleDesktopAppActivationRequest(
      { version: 1, requestId: "req-list-err", type: "list-projects" },
      dependencies({
        listProjects: () => {
          throw new Error("SECRET_INTERNAL_STACK");
        },
      }),
    );
    expect(listFailure).toEqual({
      version: 1,
      requestId: "req-list-err",
      ok: false,
      code: "internal-error",
      message: "T3 Code could not list projects.",
    });

    const openProjectListFailure = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-open-list-err",
        type: "open-project",
        projectKey: singleRemoteGroup.projectKey,
      },
      dependencies({
        listProjects: () => {
          throw new Error("SECRET_CATALOG_CRASH");
        },
      }),
    );
    expect(openProjectListFailure).toEqual({
      version: 1,
      requestId: "req-open-list-err",
      ok: false,
      code: "internal-error",
      message: "T3 Code could not list projects.",
    });

    const openFailure = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "req-open-err",
        type: "open-project",
        projectKey: singleRemoteGroup.projectKey,
      },
      dependencies({
        openThread: async () => {
          throw new Error("SECRET_OPEN_ERR");
        },
      }),
    );
    expect(openFailure).toEqual({
      version: 1,
      requestId: "req-open-err",
      ok: false,
      code: "thread-open-failed",
      message: "T3 Code could not open a new thread for the project.",
    });
  });

  it("selects active repository-root checkouts per environment for native Auto routing", () => {
    const repoIdentity = {
      canonicalKey: "gitlab.com/durfy/apps/durpdeploy",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/durfy/apps/durpdeploy.git",
      },
      provider: SourceControlProviderKind.make("gitlab"),
      owner: "durfy/apps",
      name: "durpdeploy",
      displayName: "durpdeploy",
    };
    const makeEnvProject = (input: {
      id: ProjectId;
      environmentId: EnvironmentId;
      workspaceRoot: string;
      rootPath: string;
      archivedAt?: string | null;
    }) => ({
      id: input.id,
      environmentId: input.environmentId,
      title: "durpdeploy",
      workspaceRoot: input.workspaceRoot,
      repositoryIdentity: { ...repoIdentity, rootPath: input.rootPath },
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: input.archivedAt ?? null,
    });

    const archivedRootA = makeEnvProject({
      id: ProjectId.make("a-archived-root"),
      environmentId: remoteEnvA,
      workspaceRoot: "/srv-a/old",
      rootPath: "/srv-a/old",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const nestedActiveA = makeEnvProject({
      id: ProjectId.make("a-nested"),
      environmentId: remoteEnvA,
      workspaceRoot: "/srv-a/durpdeploy/apps/api",
      rootPath: "/srv-a/durpdeploy",
    });
    const rootActiveA = makeEnvProject({
      id: ProjectId.make("a-root"),
      environmentId: remoteEnvA,
      workspaceRoot: "/srv-a/durpdeploy",
      rootPath: "/srv-a/durpdeploy",
    });
    const archivedOnlyB = makeEnvProject({
      id: ProjectId.make("b-archived"),
      environmentId: remoteEnvB,
      workspaceRoot: "/srv-b/durpdeploy",
      rootPath: "/srv-b/durpdeploy",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });

    const selected = selectLogicalProjectEnvironmentProjects(
      rootActiveA,
      [archivedRootA, nestedActiveA, rootActiveA, archivedOnlyB],
      { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    );

    expect(selected).toEqual([[remoteEnvA, rootActiveA.id]]);

    const selectedFromArchivedCurrent = selectLogicalProjectEnvironmentProjects(
      archivedOnlyB,
      [archivedRootA, nestedActiveA, rootActiveA, archivedOnlyB],
      { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    );

    expect(selectedFromArchivedCurrent).toEqual([[remoteEnvA, rootActiveA.id]]);
  });
});
