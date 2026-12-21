import {
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  DesktopAppActivationProjectGroup,
  DesktopAppActivationProjectMember,
  DesktopAppActivationRequest,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  handleDesktopAppActivationRequest,
  orderGroupMembersByDefaultCheckout,
  type DesktopAppActivationProjectCatalog,
} from "../../desktopAppActivation";
import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import { getClientSettings } from "../../hooks/useSettings";
import { readSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  allEnvironmentShellsBootstrappedAtom,
  environmentShell,
  expectsPrimaryEnvironment,
} from "../../state/shell";
import { waitForAtomValue } from "../../state/waitForAtomValue";

const LOCAL_TARGET_WAIT_TIMEOUT_MS = 10_000;
const CATALOG_READY_WAIT_TIMEOUT_MS = 10_000;

const localWorkspaceActivationReadyAtom = Atom.make((get) => {
  const localEnvironmentId = get(localEnvironmentIdAtom);
  if (localEnvironmentId === null) return false;
  const presentation = get(environmentPresentations.presentationAtom(localEnvironmentId));
  if (presentation?.connection.phase !== "connected" || presentation.serverConfig === null) {
    return false;
  }
  return get(environmentShell.hasSnapshotAtom(localEnvironmentId));
}).pipe(Atom.withLabel("web-desktop-activation-local-ready"));

async function waitForLocalTargetWithAbort(signal?: AbortSignal): Promise<void> {
  if (!expectsPrimaryEnvironment() || signal?.aborted) return;
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: localWorkspaceActivationReadyAtom,
    predicate: (isReady) => isReady,
    timeoutMs: LOCAL_TARGET_WAIT_TIMEOUT_MS,
    signal,
  });
}

async function waitForCatalogReadyWithAbort(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return await waitForAtomValue({
    registry: appAtomRegistry,
    atom: allEnvironmentShellsBootstrappedAtom,
    predicate: (isReady) => isReady,
    timeoutMs: CATALOG_READY_WAIT_TIMEOUT_MS,
    signal,
  });
}

export function DesktopAppActivationCoordinator() {
  const m = useMessages();
  const openLocalWorkspace = useOpenLocalWorkspace();
  const queueRef = useRef(Promise.resolve());
  const activation = window.desktopBridge?.appActivation;
  const ready = activation !== undefined;

  const listProjects = (options: {
    readonly includeArchived: boolean;
  }): DesktopAppActivationProjectCatalog => {
    const loadBalancingEnabled = getClientSettings().loadBalancingEnabled;
    const primaryEnvironmentId = readPrimaryEnvironmentId();
    const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    // Exclude synthetic scratch groups whose internal key contains a NUL byte (`\0no-project`).
    const allGroups = readSidebarProjectGroups(m).filter((group) => !group.isScratch);
    const orderedGroups = options.includeArchived
      ? [...pickableProjectGroups(allGroups), ...allGroups.filter((group) => group.archived)]
      : pickableProjectGroups(allGroups);

    const projects: DesktopAppActivationProjectGroup[] = orderedGroups.map((group) => {
      const visibleMembers = options.includeArchived
        ? group.memberProjects
        : group.memberProjects.filter(isPickableProjectMember);
      const membersToMap = orderGroupMembersByDefaultCheckout(
        visibleMembers.length > 0 ? visibleMembers : group.memberProjects,
        group.environmentId,
      );
      const members: DesktopAppActivationProjectMember[] = membersToMap.map((member) => {
        const presentation = presentations.get(member.environmentId) ?? null;
        const isPrimary = member.environmentId === primaryEnvironmentId;
        const isLocal =
          isPrimary ||
          member.environmentId === localEnvironmentId ||
          (presentation !== null && isDesktopLocalConnectionTarget(presentation.entry.target));
        const label =
          member.environmentLabel?.trim() ||
          presentation?.entry.target.label.trim() ||
          member.environmentId;
        return {
          environmentId: member.environmentId,
          environmentLabel: label,
          projectId: member.id,
          workspaceRoot: member.workspaceRoot,
          isPrimary,
          isLocal,
          connected: presentation?.connection.phase === "connected",
          archived: member.archivedAt != null,
        };
      });
      const distinctActiveEnvironmentCount = new Set(
        group.memberProjects.filter(isPickableProjectMember).map((member) => member.environmentId),
      ).size;
      const hasLocal = members.some((member) => member.isLocal);
      const hasRemote = members.some((member) => !member.isLocal);
      const environmentPresence =
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only";

      return {
        projectKey: group.projectKey,
        displayName: group.displayName,
        workspaceRoot: group.workspaceRoot,
        environmentPresence,
        pinned: group.pinned,
        archived: group.archived,
        isScratch: false,
        autoBalanceAvailable: loadBalancingEnabled && distinctActiveEnvironmentCount > 1,
        members,
      };
    });

    return { loadBalancingEnabled, projects };
  };

  const processRequest = useEffectEvent(
    async (request: DesktopAppActivationRequest, signal: AbortSignal) =>
      handleDesktopAppActivationRequest(
        request,
        {
          ...openLocalWorkspace.dependencies,
          listProjects,
          waitForLocalTarget: waitForLocalTargetWithAbort,
          waitForCatalogReady: waitForCatalogReadyWithAbort,
        },
        signal,
      ),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || activation === undefined) return;

    let subscribed = true;
    const controllers = new Map<string, AbortController>();
    const unsubscribeCancel = activation.onCancel?.((requestId) => {
      controllers.get(requestId)?.abort();
    });
    const unsubscribe = activation.onRequest((request) => {
      const controller = new AbortController();
      controllers.set(request.requestId, controller);
      queueRef.current = queueRef.current
        .then(async () => {
          if (controller.signal.aborted) return;
          const response = await processRequest(request, controller.signal);
          if (!controller.signal.aborted) {
            await activation.complete(response);
          }
        })
        .finally(() => {
          controllers.delete(request.requestId);
        })
        .catch(() => undefined);
    });
    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (subscribed) void activation.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      void activation.setReady(false).catch(() => undefined);
      unsubscribeCancel?.();
      unsubscribe();
    };
  }, [activation, ready]);

  return null;
}
