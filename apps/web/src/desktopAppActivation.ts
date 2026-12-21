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
  readonly waitForLocalTarget?: () => Promise<void>;
}

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: DesktopAppActivationOpenWorkspaceRequest["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function pickDefaultMember(
  group: DesktopAppActivationProjectGroup,
): DesktopAppActivationProjectMember | null {
  const active = group.members.filter((member) => !member.archived);
  const candidates = active.length > 0 ? active : group.members;
  return (
    candidates.find((member) => member.connected && member.isPrimary) ??
    candidates.find((member) => member.connected) ??
    candidates.find((member) => member.isPrimary) ??
    candidates[0] ??
    null
  );
}

export async function handleOpenLocalWorkspaceRequest(
  request: DesktopAppActivationOpenWorkspaceRequest,
  dependencies: DesktopAppOpenWorkspaceDependencies,
): Promise<DesktopAppActivationOpenSuccess | DesktopAppActivationFailure> {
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
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch (error) {
      return failure(
        request.requestId,
        "project-create-failed",
        errorMessage(error, "T3 Code could not add the project."),
      );
    }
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
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "T3 Code could not open a new thread for the project."),
    );
  }
}

async function handleOpenProjectRequest(
  request: DesktopAppActivationOpenProjectRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationOpenSuccess | DesktopAppActivationFailure> {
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

  const catalog = dependencies.listProjects({ includeArchived: true });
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
    targetMember = pickDefaultMember(group);
    if (targetMember === null) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Project "${group.displayName}" has no available environments.`,
      );
    }
    resolvedSelection = "auto";
    threadOptions = {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    };
  } else {
    targetMember = pickDefaultMember(group);
    if (targetMember === null) {
      return failure(
        request.requestId,
        "environment-unavailable",
        `Project "${group.displayName}" has no available environments.`,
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
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "T3 Code could not open a new thread for the project."),
    );
  }
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  if (request.type === "open-workspace") {
    if (dependencies.getTarget() === null && dependencies.waitForLocalTarget) {
      await dependencies.waitForLocalTarget();
    }
    return handleOpenLocalWorkspaceRequest(request, dependencies);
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
    } catch (error) {
      return failure(
        request.requestId,
        "internal-error",
        errorMessage(error, "T3 Code could not list projects."),
      );
    }
  }

  return handleOpenProjectRequest(request, dependencies);
}
