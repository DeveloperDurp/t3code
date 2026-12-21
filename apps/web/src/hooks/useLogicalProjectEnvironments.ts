import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentId,
  type ProjectId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useClientSettings } from "./useSettings";

/** Pick each environment's default checkout (preferring active repository roots over nested or archived projects). */
export function selectLogicalProjectEnvironmentProjects(
  activeProject: EnvironmentProject,
  allProjects: ReadonlyArray<EnvironmentProject>,
  projectGroupingSettings: ProjectGroupingSettings,
): Array<readonly [EnvironmentId, ProjectId]> {
  const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
  const matchingByEnvironment = new Map<EnvironmentId, EnvironmentProject[]>();
  for (const project of allProjects) {
    if (deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings) !== logicalKey) {
      continue;
    }
    const list = matchingByEnvironment.get(project.environmentId);
    if (list) list.push(project);
    else matchingByEnvironment.set(project.environmentId, [project]);
  }
  const hasAnyActiveProject = [...matchingByEnvironment.values()].some((projects) =>
    projects.some(isPickableProjectMember),
  );
  const selected: Array<readonly [EnvironmentId, ProjectId]> = [];
  for (const [environmentId, envProjects] of matchingByEnvironment) {
    const active = envProjects.filter(isPickableProjectMember);
    if (
      hasAnyActiveProject &&
      active.length === 0 &&
      environmentId !== activeProject.environmentId
    ) {
      continue;
    }
    const chosen = selectGroupDefaultProject(active.length > 0 ? active : envProjects);
    if (chosen) {
      selected.push([environmentId, chosen.id]);
    }
  }
  return selected;
}

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);

  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const envs: EnvironmentOption[] = [];
  const pushEnvironment = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
    const environment = environmentById.get(environmentId) ?? null;
    envs.push({
      environmentId,
      projectId,
      label: environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      pinned: environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
    });
  };
  if (scratchDraft) {
    for (const environment of environments) {
      const scratchRoot = availableScratchWorkspaceRoot(
        environment.connection.phase,
        environment.serverConfig,
      );
      if (scratchRoot === null && environment.environmentId !== activeProject.environmentId)
        continue;
      const scratchProject =
        environment.environmentId === activeProject.environmentId
          ? activeProject
          : allProjects.find(
              (p) =>
                p.environmentId === environment.environmentId && isScratchProject(p, scratchRoot),
            );
      pushEnvironment(environment.environmentId, scratchProject?.id ?? null);
    }
  } else {
    for (const [environmentId, projectId] of selectLogicalProjectEnvironmentProjects(
      activeProject,
      allProjects,
      projectGroupingSettings,
    )) {
      pushEnvironment(environmentId, projectId);
    }
  }
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}
