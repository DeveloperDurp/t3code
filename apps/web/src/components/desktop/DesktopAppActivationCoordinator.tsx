import {
  isPickableProjectMember,
  pickableProjectGroups,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import type { DesktopAppActivationRequest } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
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

const localReadyAtom = Atom.make((get) => {
  const id = get(localEnvironmentIdAtom);
  if (!id) return false;
  const p = get(environmentPresentations.presentationAtom(id));
  return (
    p?.connection.phase === "connected" &&
    !!p.serverConfig &&
    get(environmentShell.hasSnapshotAtom(id))
  );
});

const waitReady = (atom: Atom.Atom<boolean>, signal?: AbortSignal) =>
  waitForAtomValue({
    registry: appAtomRegistry,
    atom,
    predicate: Boolean,
    timeoutMs: 10_000,
    signal,
  });

function buildProjectCatalog(opts: {
  readonly includeArchived: boolean;
  readonly projectKey?: string;
}) {
  const settings = getClientSettings();
  const { loadBalancingEnabled } = settings;
  const primaryId = readPrimaryEnvironmentId();
  const localId = appAtomRegistry.get(localEnvironmentIdAtom);
  const pres = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const all = readSidebarProjectGroups(
    settings,
    primaryId,
    (id) => pres.get(id)?.entry.target.label ?? null,
  ).filter((g) => !g.isScratch);
  const groups = opts.projectKey
    ? all.filter((g) => g.projectKey === opts.projectKey)
    : opts.includeArchived
      ? [...pickableProjectGroups(all), ...all.filter((g) => g.archived)]
      : pickableProjectGroups(all);
  return {
    loadBalancingEnabled,
    projects: groups.map((g) => {
      const active = g.memberProjects.filter(isPickableProjectMember);
      const vis = opts.includeArchived || !active.length ? g.memberProjects : active;
      const ordered = [...new Set(vis.map((m) => m.environmentId))]
        .toSorted((a, b) => (a === g.environmentId ? -1 : b === g.environmentId ? 1 : 0))
        .flatMap((eid) =>
          [true, false].flatMap((pick) => {
            const b = vis.filter(
              (m) => m.environmentId === eid && isPickableProjectMember(m) === pick,
            );
            const d = selectGroupDefaultProject(b);
            return d ? [d, ...b.filter((m) => m.id !== d.id)] : [];
          }),
        );
      const members = ordered.map((mem) => {
        const p = pres.get(mem.environmentId);
        const tgt = p?.entry.target;
        const isPrimary = mem.environmentId === primaryId;
        const isLocal =
          isPrimary ||
          mem.environmentId === localId ||
          (!!tgt && isDesktopLocalConnectionTarget(tgt));
        return {
          environmentId: mem.environmentId,
          environmentLabel: mem.environmentLabel?.trim() || tgt?.label.trim() || mem.environmentId,
          projectId: mem.id,
          workspaceRoot: mem.workspaceRoot,
          isPrimary,
          isLocal,
          connected: p?.connection.phase === "connected",
          archived: mem.archivedAt != null,
        };
      });
      const hasLocal = members.some((x) => x.isLocal);
      const hasRemote = members.some((x) => !x.isLocal);
      const environmentPresence: "local-only" | "remote-only" | "mixed" =
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only";
      return {
        projectKey: g.projectKey,
        displayName: g.displayName,
        workspaceRoot: g.workspaceRoot,
        environmentPresence,
        pinned: g.pinned,
        archived: g.archived,
        isScratch: false,
        autoBalanceAvailable:
          loadBalancingEnabled && new Set(active.map((x) => x.environmentId)).size > 1,
        members,
      };
    }),
  };
}

export function DesktopAppActivationCoordinator() {
  const openLocalWorkspace = useOpenLocalWorkspace();
  const queueRef = useRef(Promise.resolve());
  const activation = window.desktopBridge?.appActivation;

  const processRequest = useEffectEvent(
    async (request: DesktopAppActivationRequest, signal: AbortSignal) =>
      openLocalWorkspace.open(request, {
        listProjects: buildProjectCatalog,
        waitForLocalTarget: async (s) => {
          if (expectsPrimaryEnvironment()) await waitReady(localReadyAtom, s);
        },
        waitForCatalogReady: (s) => waitReady(allEnvironmentShellsBootstrappedAtom, s),
        signal,
      }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (activation === undefined) return;

    let subscribed = true;
    const ctrls = new Map<string, AbortController>();
    const unsubCancel = activation.onCancel?.((id) => ctrls.get(id)?.abort());
    const unsubscribe = activation.onRequest((request) => {
      const ctrl = new AbortController();
      ctrls.set(request.requestId, ctrl);
      queueRef.current = queueRef.current
        .then(async () => {
          if (ctrl.signal.aborted) return;
          const response = await processRequest(request, ctrl.signal);
          if (!ctrl.signal.aborted) await activation.complete(response);
        })
        .finally(() => ctrls.delete(request.requestId))
        .catch(() => undefined);
    });
    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (subscribed) void activation.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      for (const c of ctrls.values()) c.abort();
      void activation.setReady(false).catch(() => undefined);
      unsubCancel?.();
      unsubscribe();
    };
  }, [activation]);

  return null;
}
