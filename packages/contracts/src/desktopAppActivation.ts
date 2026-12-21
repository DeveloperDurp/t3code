import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION = 1 as const;

export const DesktopAppActivationPlatform = Schema.Literals(["darwin", "linux", "win32"]);
export type DesktopAppActivationPlatform = typeof DesktopAppActivationPlatform.Type;

export const DesktopAppActivationEnvironmentSelection = Schema.Literals(["auto", "manual"]);
export type DesktopAppActivationEnvironmentSelection =
  typeof DesktopAppActivationEnvironmentSelection.Type;

export const DesktopAppActivationOpenWorkspaceRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("open-workspace"),
  workspaceRoot: TrimmedNonEmptyString,
  platform: DesktopAppActivationPlatform,
});
export type DesktopAppActivationOpenWorkspaceRequest =
  typeof DesktopAppActivationOpenWorkspaceRequest.Type;

export const DesktopAppActivationListProjectsRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("list-projects"),
  includeArchived: Schema.optional(Schema.Boolean),
});
export type DesktopAppActivationListProjectsRequest =
  typeof DesktopAppActivationListProjectsRequest.Type;

export const DesktopAppActivationOpenProjectRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("open-project"),
  projectKey: TrimmedNonEmptyString,
  environmentSelection: Schema.optional(DesktopAppActivationEnvironmentSelection),
  environmentId: Schema.optional(EnvironmentId),
});
export type DesktopAppActivationOpenProjectRequest =
  typeof DesktopAppActivationOpenProjectRequest.Type;

export const DesktopAppActivationRequest = Schema.Union([
  DesktopAppActivationOpenWorkspaceRequest,
  DesktopAppActivationListProjectsRequest,
  DesktopAppActivationOpenProjectRequest,
]);
export type DesktopAppActivationRequest = typeof DesktopAppActivationRequest.Type;

export const DesktopAppActivationErrorCode = Schema.Literals([
  "invalid-request",
  "renderer-unavailable",
  "environment-unavailable",
  "platform-mismatch",
  "project-not-found",
  "auto-balance-unavailable",
  "project-create-failed",
  "thread-open-failed",
  "request-timeout",
  "internal-error",
]);
export type DesktopAppActivationErrorCode = typeof DesktopAppActivationErrorCode.Type;

export const DesktopAppActivationProjectMember = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: TrimmedNonEmptyString,
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  isPrimary: Schema.Boolean,
  isLocal: Schema.Boolean,
  connected: Schema.Boolean,
  archived: Schema.Boolean,
});
export type DesktopAppActivationProjectMember = typeof DesktopAppActivationProjectMember.Type;

export const DesktopAppActivationProjectGroup = Schema.Struct({
  projectKey: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  environmentPresence: Schema.Literals(["local-only", "remote-only", "mixed"]),
  pinned: Schema.Boolean,
  archived: Schema.Boolean,
  isScratch: Schema.Boolean,
  autoBalanceAvailable: Schema.Boolean,
  members: Schema.Array(DesktopAppActivationProjectMember),
});
export type DesktopAppActivationProjectGroup = typeof DesktopAppActivationProjectGroup.Type;

export const DesktopAppActivationOpenSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  projectId: ProjectId,
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  projectKey: Schema.optional(TrimmedNonEmptyString),
  environmentSelection: Schema.optional(DesktopAppActivationEnvironmentSelection),
});
export type DesktopAppActivationOpenSuccess = typeof DesktopAppActivationOpenSuccess.Type;

export const DesktopAppActivationListProjectsSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  type: Schema.Literal("list-projects"),
  loadBalancingEnabled: Schema.Boolean,
  projects: Schema.Array(DesktopAppActivationProjectGroup),
});
export type DesktopAppActivationListProjectsSuccess =
  typeof DesktopAppActivationListProjectsSuccess.Type;

export const DesktopAppActivationSuccess = Schema.Union([
  DesktopAppActivationOpenSuccess,
  DesktopAppActivationListProjectsSuccess,
]);
export type DesktopAppActivationSuccess = typeof DesktopAppActivationSuccess.Type;

export const DesktopAppActivationFailure = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(false),
  code: DesktopAppActivationErrorCode,
  message: TrimmedNonEmptyString,
});
export type DesktopAppActivationFailure = typeof DesktopAppActivationFailure.Type;

export const DesktopAppActivationResponse = Schema.Union([
  DesktopAppActivationOpenSuccess,
  DesktopAppActivationListProjectsSuccess,
  DesktopAppActivationFailure,
]);
export type DesktopAppActivationResponse = typeof DesktopAppActivationResponse.Type;
