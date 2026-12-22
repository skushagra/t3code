import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { pullRequestProjectQueries } from "./pullRequestListMerge.ts";

const environmentId = EnvironmentId.make("env");
const project = (id: string) => ({ id: ProjectId.make(id), environmentId });

describe("pullRequestProjectQueries", () => {
  it("a workspace-filtered project list still sends explicit projectIds", () => {
    const all = [project("a"), project("b"), project("c")];
    const queries = pullRequestProjectQueries(
      all.slice(0, 2),
      [environmentId],
      undefined,
      undefined,
      new Map([[environmentId, all.length]]),
    );
    expect(queries).toEqual([{ environmentId, projectIds: [all[0]!.id, all[1]!.id] }]);
  });

  it("omits projectIds when every project of the environment is read", () => {
    const all = [project("a"), project("b")];
    expect(
      pullRequestProjectQueries(
        all,
        [environmentId],
        undefined,
        undefined,
        new Map([[environmentId, 2]]),
      ),
    ).toEqual([{ environmentId }]);
    expect(pullRequestProjectQueries(all, [environmentId])).toEqual([{ environmentId }]);
  });
});
