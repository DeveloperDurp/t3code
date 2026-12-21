import { ProjectId, ThreadId, type DesktopAppActivationRequest } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { DesktopAppActivationBroker } from "./DesktopAppActivationBroker.ts";

const openWorkspaceRequest: DesktopAppActivationRequest = {
  version: 1,
  requestId: "request-1",
  type: "open-workspace",
  workspaceRoot: "/workspace/project",
  platform: "linux",
};

const listProjectsRequest: DesktopAppActivationRequest = {
  version: 1,
  requestId: "request-list",
  type: "list-projects",
};

const openProjectRequest: DesktopAppActivationRequest = {
  version: 1,
  requestId: "request-open-project",
  type: "open-project",
  projectKey: "repo:github.com/org/app",
  environmentSelection: "auto",
};

describe("DesktopAppActivationBroker", () => {
  it("focuses immediately and waits for renderer readiness on open-workspace", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });

    const response = broker.request(openWorkspaceRequest);
    expect(activate).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();

    broker.registerRenderer(send);
    expect(send).toHaveBeenCalledWith(openWorkspaceRequest);
    broker.complete({
      version: 1,
      requestId: openWorkspaceRequest.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(response).resolves.toMatchObject({ ok: true, projectId: "project-1" });
    broker.close();
  });

  it("does not focus the window when listing projects", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });
    broker.registerRenderer(send);

    const response = broker.request(listProjectsRequest);
    expect(activate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(listProjectsRequest);

    broker.complete({
      version: 1,
      requestId: listProjectsRequest.requestId,
      ok: true,
      type: "list-projects",
      loadBalancingEnabled: true,
      projects: [],
    });

    await expect(response).resolves.toMatchObject({
      ok: true,
      type: "list-projects",
      loadBalancingEnabled: true,
      projects: [],
    });
    broker.close();
  });

  it("focuses the window when opening a project by key", async () => {
    const activate = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate });
    broker.registerRenderer(send);

    const response = broker.request(openProjectRequest);
    expect(activate).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(openProjectRequest);

    broker.complete({
      version: 1,
      requestId: openProjectRequest.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    });

    await expect(response).resolves.toMatchObject({ ok: true, projectId: "project-1" });
    broker.close();
  });

  it("notifies the renderer when a dispatched request is cancelled and advances the queue", async () => {
    const activate = vi.fn();
    const onCancel = vi.fn();
    const send = vi.fn();
    const broker = new DesktopAppActivationBroker({
      requestTimeoutMs: 1_000,
      activate,
      onCancel,
    });
    broker.registerRenderer(send);

    const first = broker.request(openWorkspaceRequest);
    const second = broker.request(listProjectsRequest);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(openWorkspaceRequest);

    broker.cancel(openWorkspaceRequest.requestId);
    expect(onCancel).toHaveBeenCalledWith(openWorkspaceRequest.requestId);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(listProjectsRequest);

    await expect(first).resolves.toMatchObject({ ok: false, code: "renderer-unavailable" });
    broker.complete({
      version: 1,
      requestId: listProjectsRequest.requestId,
      ok: true,
      type: "list-projects",
      loadBalancingEnabled: false,
      projects: [],
    });
    await expect(second).resolves.toMatchObject({ ok: true, type: "list-projects" });
    broker.close();
  });
});
