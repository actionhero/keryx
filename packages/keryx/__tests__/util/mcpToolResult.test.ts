import { describe, expect, test } from "bun:test";
import { ErrorType, TypedError } from "../../classes/TypedError";
import { toolErrorResult } from "../../util/mcpToolResult";

describe("toolErrorResult", () => {
  test("returns the error as JSON text and structuredContent", () => {
    const result = toolErrorResult({ message: "nope", type: "SOME_TYPE" });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text)).toEqual({
      error: "nope",
      type: "SOME_TYPE",
    });
    expect(result.structuredContent).toEqual({
      error: "nope",
      type: "SOME_TYPE",
    });
  });

  test("includes key and every validation issue so an agent can fix them all", () => {
    const issues = [
      { path: "name", code: "too_small", message: "Too small" },
      { path: "participants.2.name", code: "too_small", message: "Too small" },
      {
        path: "password",
        code: "too_small",
        message: "Too small",
        secret: true,
      },
    ];
    const error = new TypedError({
      message: "Too small",
      type: ErrorType.CONNECTION_ACTION_PARAM_REQUIRED,
      key: "name",
      value: "ab",
      details: { issues },
    });

    const result = toolErrorResult(error);
    const expected = {
      error: "Too small",
      type: ErrorType.CONNECTION_ACTION_PARAM_REQUIRED,
      key: "name",
      details: { issues },
    };
    const content = result.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text)).toEqual(expected);
    expect(result.structuredContent).toEqual(expected);
  });
});
