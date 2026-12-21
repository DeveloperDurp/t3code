import {
  isPickableProjectMember,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  type DesktopAppActivationEnvironmentSelection,
  type DesktopAppActivationFailure,
  type DesktopAppActivationOpenProjectRequest,
  type DesktopAppActivationOpenSuccess,
  type DesktopAppActivationOpenWorkspaceRequest,
  type DesktopAppActivationProjectGroup,
  type DesktopAppActivationProjectMember,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
  type EnvironmentId,
  type ExecutionEnvironmentPlatformOs,
  type ProjectId,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";

export interface DesktopAppActivationProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export interface DesktopAppActivationTarget {
  readonly environmentId: EnvironmentId;
  readonly platform: ExecutionEnvironmentPlatformOs;
}

export interface DesktopAppActivationProjectCatalog {
  readonly loadBalancingEnabled: boolean;
  readonly projects: ReadonlyArray<DesktopAppActivationProjectGroup>;
}

export interface DesktopAppActivationOpenThreadOptions {
  readonly environmentSelection?: DesktopAppActivationEnvironmentSelection;
  readonly loadBalancedEnvironmentId?: EnvironmentId | null;
}

export interface DesktopAppOpenWorkspaceDependencies {
  readonly getTarget: () => DesktopAppActivationTarget | null;
  readonly findProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => DesktopAppActivationProject | null;
  readonly createProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<ProjectId>;
  readonly waitForProject: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
    options?: DesktopAppActivationOpenThreadOptions,
  ) => Promise<{ readonly threadId: ThreadId } | null>;
}

export interface DesktopAppActivationDependencies extends DesktopAppOpenWorkspaceDependencies {
  readonly listProjects?: (options: {
    readonly includeArchived: boolean;
  }) => DesktopAppActivationProjectCatalog;
  readonly waitForLocalTarget?: (signal?: AbortSignal) => Promise<void>;
  readonly waitForCatalogReady?: (signal?: AbortSignal) => Promise<boolean>;
}

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION, requestId, ok: false, code, message };
}

function cancelledFailure(requestId: string): DesktopAppActivationFailure {
  return failure(
    requestId,
    "renderer-unavailable",
    "The desktop app activation request was cancelled.",
  );
}

function desktopPlatformToEnvironmentOs(
  platform: DesktopAppActivationOpenWorkspaceRequest["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

/** Order each environment's checkouts with its repository root first so CLI opens match sidebar defaults. */
export function orderGroupMembersByDefaultCheckout<
  TMember extends Pick<
    EnvironmentProject,
    "id" | "environmentId" | "workspaceRoot" | "repositoryIdentity" | "archivedAt"
  >,
>(members: ReadonlyArray<TMember>, representativeEnvironmentId: EnvironmentId): TMember[] {
  const byEnvironment = new Map<EnvironmentId, TMember[]>();
  for (const member of members) {
    const list = byEnvironment.get(member.environmentId);
    if (list) list.push(member);
    else byEnvironment.set(member.environmentId, [member]);
  }
  const orderedEnvironmentIds = [...byEnvironment.keys()].toSorted((left, right) => {
    if (left === representativeEnvironmentId && right !== representativeEnvironmentId) return -1;
    if (right === representativeEnvironmentId && left !== representativeEnvironmentId) return 1;
    return 0;
  });

  const ordered: TMember[] = [];
  for (const envId of orderedEnvironmentIds) {
    const envMembers = byEnvironment.get(envId)!;
    const active = envMembers.filter(isPickableProjectMember);
    const archived = envMembers.filter((member) => !isPickableProjectMember(member));
    const defaultActive = selectGroupDefaultProject(active);
    if (defaultActive) {
      ordered.push(defaultActive, ...active.filter((member) => member.id !== defaultActive.id));
    }
    const defaultArchived = selectGroupDefaultProject(archived);
    if (defaultArchived) {
      ordered.push(
        defaultArchived,
        ...archived.filter((member) => member.id !== defaultArchived.id),
      );
    }
  }
  return ordered;
}

function pickConnectedMember(
  group: DesktopAppActivationProjectGroup,
): DesktopAppActivationProjectMember | null {
  const active = group.members.filter((member) => !member.archived);
  const candidates = active.length > 0 ? active : group.members;
  const connected = candidates.filter((member) => member.connected);
  return connected.find((member) => member.isPrimary) ?? connected[0] ?? null;
}

export async function handleOpenLocalWorkspaceRequest(
  request: DesktopAppActivationOpenWorkspaceRequest,
  dependencies: DesktopAppOpenWorkspaceDependencies,
  signal?: AbortSignal,
): Promise<DesktopAppActivationOpenSuccess | DesktopAppActivationFailure> {
  if (signal?.aborted) {
    return cancelledFailure(request.requestId);
  }
  const target = dependencies.getTarget();
  if (target === null) {
    return failure(
      request.requestId,
      "environment-unavailable",
      "The desktop app's primary local environment is not connected.",
    );
  }

  const requestPlatform = desktopPlatformToEnvironmentOs(request.platform);
  if (requestPlatform !== target.platform) {
    return failure(
      request.requestId,
      "platform-mismatch",
      `The command path is for ${requestPlatform}, but the desktop app's primary environment uses ${target.platform}. Cross-platform path mapping is not supported.`,
    );
  }

  let projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  if (projectId === null) {
    if (signal?.aborted) {
      return cancelledFailure(request.requestId);
    }
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch {
      return failure(
        request.requestId,
        "project-create-failed",
        "T3 Code could not add the project.",
      );
    }
  }

  if (signal?.aborted) {
    return cancelledFailure(request.requestId);
  }
  try {
    const opened = await dependencies.openThread({
      environmentId: target.environmentId,
      projectId,
    });
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "T3 Code could not open a new thread for the project.",
      );
    }
    return {
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId: request.requestId,
      ok: true,
      projectId,
      threadId: opened.threadId,
      environmentId: target.environmentId,
    };
  } catch {
    return failure(
      request.requestId,
      "thread-open-failed",
      "T3 Code could not open a new thread for the project.",
    );
  }
}

async function handleOpenProjectRequest(
  request: DesktopAppActivationOpenProjectRequest,
  dependencies: DesktopAppActivationDependencies,
  signal?: AbortSignal,
): Promise<DesktopAppActivationOpenSuccess | DesktopAppActivationFailure> {
  if (signal?.aborted) {
    return cancelledFailure(request.requestId);
  }
  if (request.environmentSelection === "auto" && request.environmentId !== undefined) {
    return failure(
      request.requestId,
      "invalid-request",
      "Cannot combine auto-balance with an explicit environment.",
    );
  }
  if (!dependencies.listProjects) {
    return failure(
      request.requestId,
      "internal-error",
      "Project listing is unavailable in this desktop renderer.",
    );
  }

  let catalog: DesktopAppActivationProjectCatalog;
  try {
    catalog = dependencies.listProjects({ includeArchived: true });
  } catch {
    return failure(request.requestId, "internal-error", "T3 Code could not list projects.");
  }
  const group =
    catalog.projects.find((candidate) => candidate.projectKey === request.projectKey) ?? null;
  if (group === null) {
    return failure(
      request.requestId,
      "project-not-found",
      `No project found for key "${request.projectKey}".`,
    );
  }

  let targetMember: DesktopAppActivationProjectMember | null = null;
  let threadOptions: DesktopAppActivationOpenThreadOptions | undefined;
  let resolvedSelection: DesktopAppActivationEnvironmentSelection | undefined;

  if (request.environmentId !== undefined) {
    const matchingMembers = group.members.filter(
      (member) => member.environmentId === request.environmentId,
    );
    targetMember = matchingMembers.find((member) => !member.archived) ?? matchingMembers[0] ?? null;
    if (targetMember === null) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Project "${group.displayName}" is not available on environment "${request.environmentId}".`,
      );
    }
    if (!targetMember.connected) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Environment "${request.environmentId}" is not connected.`,
      );
    }
    resolvedSelection = "manual";
    threadOptions = {
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    };
  } else if (request.environmentSelection === "auto") {
    if (!catalog.loadBalancingEnabled) {
      return failure(
        request.requestId,
        "auto-balance-unavailable",
        "Auto balance is disabled in T3 Code settings.",
      );
    }
    if (!group.autoBalanceAvailable) {
      return failure(
        request.requestId,
        "auto-balance-unavailable",
        `Project "${group.displayName}" cannot use auto balance because it is not available on multiple environments.`,
      );
    }
    targetMember = pickConnectedMember(group);
    if (targetMember === null) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Project "${group.displayName}" has no connected environments.`,
      );
    }
    resolvedSelection = "auto";
    threadOptions = {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    };
  } else {
    targetMember = pickConnectedMember(group);
    if (targetMember === null) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Project "${group.displayName}" has no connected environments.`,
      );
    }
    if (request.environmentSelection === "manual") {
      resolvedSelection = "manual";
      threadOptions = {
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      };
    }
  }

  if (signal?.aborted) {
    return cancelledFailure(request.requestId);
  }
  try {
    const opened = await dependencies.openThread(
      {
        environmentId: targetMember.environmentId,
        projectId: targetMember.projectId,
      },
      threadOptions,
    );
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "T3 Code could not open a new thread for the project.",
      );
    }
    return {
      version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
      requestId: request.requestId,
      ok: true,
      projectId: targetMember.projectId,
      threadId: opened.threadId,
      environmentId: targetMember.environmentId,
      projectKey: group.projectKey,
      ...(resolvedSelection === undefined ? {} : { environmentSelection: resolvedSelection }),
    };
  } catch {
    return failure(
      request.requestId,
      "thread-open-failed",
      "T3 Code could not open a new thread for the project.",
    );
  }
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
  signal?: AbortSignal,
): Promise<DesktopAppActivationResponse> {
  if (signal?.aborted) {
    return cancelledFailure(request.requestId);
  }
  if (request.type === "open-workspace") {
    if (dependencies.getTarget() === null && dependencies.waitForLocalTarget) {
      await dependencies.waitForLocalTarget(signal);
    }
    return handleOpenLocalWorkspaceRequest(request, dependencies, signal);
  }

  if (dependencies.waitForCatalogReady) {
    const ready = await dependencies.waitForCatalogReady(signal);
    if (signal?.aborted) {
      return cancelledFailure(request.requestId);
    }
    if (!ready) {
      return failure(
        request.requestId,
        "request-timeout",
        "The desktop app did not finish loading projects in time.",
      );
    }
  }

  if (request.type === "list-projects") {
    if (!dependencies.listProjects) {
      return failure(
        request.requestId,
        "internal-error",
        "Project listing is unavailable in this desktop renderer.",
      );
    }
    try {
      const catalog = dependencies.listProjects({
        includeArchived: request.includeArchived === true,
      });
      return {
        version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
        requestId: request.requestId,
        ok: true,
        type: "list-projects",
        loadBalancingEnabled: catalog.loadBalancingEnabled,
        projects: catalog.projects,
      };
    } catch {
      return failure(request.requestId, "internal-error", "T3 Code could not list projects.");
    }
  }

  return handleOpenProjectRequest(request, dependencies, signal);
}
