import { OrchestratorMcpFailure, SpaceName, type SpaceError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as SpaceService from "../spaces/SpaceService.ts";

export const spaceFailureCode = (error: SpaceError) =>
  error.reason === "storage" ? ("orchestration_error" as const) : ("invalid_request" as const);

export const spaceFailure = (error: SpaceError) =>
  new OrchestratorMcpFailure({ code: spaceFailureCode(error), message: error.message });

const decodeSpaceName = Schema.decodeUnknownOption(SpaceName);

/** A workspace id or exact name. The service does not length-check what it matches against. */
export const validSpaceReference = Effect.fn("McpSpace.validSpaceReference")(function* (
  value: string,
  field: string,
) {
  const reference = decodeSpaceName(value);
  if (Option.isNone(reference)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`${field}\` must be a workspace id or name of 1 to 64 characters.`,
    });
  }
  return reference.value;
});

export const resolveSpace = Effect.fn("McpSpace.resolveSpace")(function* (
  value: string,
  field: string,
) {
  const reference = yield* validSpaceReference(value, field);
  const spaces = yield* SpaceService.SpaceService;
  return yield* spaces
    .resolve(reference)
    .pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) }));
});
