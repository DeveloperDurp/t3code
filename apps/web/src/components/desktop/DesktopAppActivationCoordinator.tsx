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
  type DesktopAppActivationProjectCatalog,
} from "../../desktopAppActivation";
import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";
import { getClientSettings } from "../../hooks/useSettings";
import { readSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPrimaryEnvironmentId, useEnvironmentCatalogReady } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentShell, expectsPrimaryEnvironment } from "../../state/shell";
import { waitForAtomValue } from "../../state/waitForAtomValue";

const LOCAL_TARGET_WAIT_TIMEOUT_MS = 10_000;

const localWorkspaceActivationReadyAtom = Atom.make((get) => {
  const localEnvironmentId = get(localEnvironmentIdAtom);
  if (localEnvironmentId === null) return false;
  const presentation = get(environmentPresentations.presentationAtom(localEnvironmentId));
  if (presentation?.connection.phase !== "connected" || presentation.serverConfig === null) {
    return false;
  }
  return get(environmentShell.hasSnapshotAtom(localEnvironmentId));
}).pipe(Atom.withLabel("web-desktop-activation-local-ready"));

export function DesktopAppActivationCoordinator() {
  const m = useMessages();
  const openLocalWorkspace = useOpenLocalWorkspace();
  const catalogReady = useEnvironmentCatalogReady();
  const queueRef = useRef(Promise.resolve());
  const activation = window.desktopBridge?.appActivation;
  const ready = activation !== undefined && catalogReady;

  const listProjects = (options: {
    readonly includeArchived: boolean;
  }): DesktopAppActivationProjectCatalog => {
    const loadBalancingEnabled = getClientSettings().loadBalancingEnabled;
    const primaryEnvironmentId = readPrimaryEnvironmentId();
    const localEnvironmentId = appAtomRegistry.get(localEnvironmentIdAtom);
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const allGroups = readSidebarProjectGroups(m);
    const orderedGroups = options.includeArchived
      ? [...pickableProjectGroups(allGroups), ...allGroups.filter((group) => group.archived)]
      : pickableProjectGroups(allGroups);

    const projects: DesktopAppActivationProjectGroup[] = orderedGroups.map((group) => {
      const visibleMembers = options.includeArchived
        ? group.memberProjects
        : group.memberProjects.filter(isPickableProjectMember);
      const membersToMap = visibleMembers.length > 0 ? visibleMembers : group.memberProjects;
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
        isScratch: group.isScratch === true,
        autoBalanceAvailable:
          loadBalancingEnabled && !group.isScratch && distinctActiveEnvironmentCount > 1,
        members,
      };
    });

    return { loadBalancingEnabled, projects };
  };

  const processRequest = useEffectEvent(async (request: DesktopAppActivationRequest) =>
    handleDesktopAppActivationRequest(request, {
      ...openLocalWorkspace.dependencies,
      listProjects,
      waitForLocalTarget: async () => {
        if (!expectsPrimaryEnvironment()) return;
        await waitForAtomValue({
          registry: appAtomRegistry,
          atom: localWorkspaceActivationReadyAtom,
          predicate: (isReady) => isReady,
          timeoutMs: LOCAL_TARGET_WAIT_TIMEOUT_MS,
        });
      },
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || activation === undefined) return;

    let subscribed = true;
    const unsubscribe = activation.onRequest((request) => {
      queueRef.current = queueRef.current.then(async () => {
        const response = await processRequest(request);
        await activation.complete(response);
      });
      queueRef.current = queueRef.current.catch(() => undefined);
    });
    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (subscribed) void activation.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      void activation.setReady(false).catch(() => undefined);
      unsubscribe();
    };
  }, [activation, ready]);

  return null;
}
