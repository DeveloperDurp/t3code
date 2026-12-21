import type {
  DesktopAppActivationEnvironmentSelection,
  DesktopAppActivationFailure,
  DesktopAppActivationProjectGroup,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ProjectId,
  ScopedProjectRef,
  ThreadId,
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

export interface DesktopAppActivationDependencies {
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
    options?: {
      readonly environmentSelection?: DesktopAppActivationEnvironmentSelection;
      readonly loadBalancedEnvironmentId?: EnvironmentId | null;
    },
  ) => Promise<{ readonly threadId: ThreadId } | null>;
  readonly listProjects?: (options: {
    readonly includeArchived: boolean;
    readonly projectKey?: string;
  }) => {
    readonly loadBalancingEnabled: boolean;
    readonly projects: ReadonlyArray<DesktopAppActivationProjectGroup>;
  };
  readonly waitForLocalTarget?: (signal?: AbortSignal) => Promise<void>;
  readonly waitForCatalogReady?: (signal?: AbortSignal) => Promise<boolean>;
  readonly signal?: AbortSignal | undefined;
}

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: 1, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: Extract<DesktopAppActivationRequest, { readonly type: "open-workspace" }>["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

const cancelled = (id: string) =>
  failure(id, "renderer-unavailable", "The desktop app activation request was cancelled.");

async function handleCatalogRequest(
  req: Exclude<DesktopAppActivationRequest, { readonly type: "open-workspace" }>,
  deps: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  const err = (code: DesktopAppActivationFailure["code"], msg: string) =>
    failure(req.requestId, code, msg);
  if (deps.waitForCatalogReady && !(await deps.waitForCatalogReady(deps.signal)))
    return deps.signal?.aborted ? cancelled(req.requestId) : err("request-timeout", "Timed out.");
  if (deps.signal?.aborted) return cancelled(req.requestId);
  if (req.type === "open-project" && req.environmentSelection === "auto" && req.environmentId)
    return err("invalid-request", "Cannot combine auto-balance with an explicit environment.");
  if (!deps.listProjects) return err("internal-error", "Project listing unavailable.");
  let catalog;
  try {
    catalog = deps.listProjects(
      req.type === "list-projects"
        ? { includeArchived: req.includeArchived === true }
        : { includeArchived: true, projectKey: req.projectKey },
    );
  } catch {
    return err("internal-error", "Could not list projects.");
  }
  if (req.type === "list-projects")
    return { version: 1, requestId: req.requestId, ok: true, type: "list-projects", ...catalog };
  const g = catalog.projects.find((c) => c.projectKey === req.projectKey);
  if (!g) return err("project-not-found", `No project for key "${req.projectKey}".`);
  let selection = req.environmentSelection;
  let member;
  if (req.environmentId !== undefined) {
    const ms = g.members.filter((m) => m.environmentId === req.environmentId);
    member = ms.find((m) => !m.archived) ?? ms[0];
    if (!member) return err("environment-unavailable", `Not on "${req.environmentId}".`);
    if (!member.connected) return err("environment-unavailable", `"${req.environmentId}" offline.`);
    selection = "manual";
  } else {
    if (selection === "auto" && (!catalog.loadBalancingEnabled || !g.autoBalanceAvailable))
      return err("auto-balance-unavailable", "Auto balance is unavailable.");
    const active = g.members.filter((m) => !m.archived);
    const conn = (active.length ? active : g.members).filter((m) => m.connected);
    member = conn.find((m) => m.isPrimary) ?? conn[0];
    if (!member) return err("environment-unavailable", "No connected environments.");
  }
  if (deps.signal?.aborted) return cancelled(req.requestId);
  try {
    const opened = await deps.openThread(
      { environmentId: member.environmentId, projectId: member.projectId },
      selection ? { environmentSelection: selection, loadBalancedEnvironmentId: null } : undefined,
    );
    if (!opened) return err("thread-open-failed", "Could not open thread.");
    return {
      version: 1,
      requestId: req.requestId,
      ok: true,
      projectId: member.projectId,
      threadId: opened.threadId,
      environmentId: member.environmentId,
      projectKey: g.projectKey,
      ...(selection && { environmentSelection: selection }),
    };
  } catch {
    return err("thread-open-failed", "Could not open thread.");
  }
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  if (dependencies.signal?.aborted) return cancelled(request.requestId);
  if (request.type !== "open-workspace") return handleCatalogRequest(request, dependencies);
  if (dependencies.getTarget() === null && dependencies.waitForLocalTarget) {
    await dependencies.waitForLocalTarget(dependencies.signal);
    if (dependencies.signal?.aborted) return cancelled(request.requestId);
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
    if (dependencies.signal?.aborted) return cancelled(request.requestId);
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
  if (dependencies.signal?.aborted) return cancelled(request.requestId);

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
      version: 1,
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
