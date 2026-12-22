import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pickHomeProject } from "./homeDraft";

const ENV = EnvironmentId.make("local");

describe("pickHomeProject", () => {
  it("picks nothing while workspaces are still loading, so a project from another one is not chosen", () => {
    const project = { environmentId: ENV, id: ProjectId.make("p"), archivedAt: null } as never;
    const input = {
      projects: [project],
      threads: [],
      connectedEnvironmentIds: [ENV],
      primary: { environmentId: ENV, connection: { phase: "connected" } },
    };
    expect(pickHomeProject({ ...input, spacesSettled: false })).toBeNull();
    expect(pickHomeProject({ ...input, spacesSettled: true })).toBe(project);
  });
});
