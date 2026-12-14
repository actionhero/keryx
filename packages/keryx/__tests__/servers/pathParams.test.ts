import { beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { api } from "../../api";
import { type Action, HTTP_METHOD } from "../../classes/Action";
import { useTestServer } from "../setup";

/**
 * Path params reach the action percent-decoded, the same as query and body params (#608).
 */

const getUrl = useTestServer();

beforeAll(() => {
  const player: Action = {
    name: "test:path-params:player",
    description: "echoes the username path param",
    inputs: z.object({ username: z.string().max(2) }),
    web: { route: "/test/players/:username", method: HTTP_METHOD.GET },
    run: async (params: { username: string }) => ({
      username: params.username,
    }),
  } as Action;

  api.actions.actions.push(player);
});

describe("path params", () => {
  test("are percent-decoded before reaching the action", async () => {
    const res = await fetch(`${getUrl()}/api/test/players/%E4%B7%80%E4%B7%81`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { username: string };
    // Zod's max(2) counts the decoded characters, not the 18 encoded ones.
    expect(body.username).toBe("䷀䷁");
  });

  test("a malformed escape passes through unchanged instead of erroring", async () => {
    const res = await fetch(`${getUrl()}/api/test/players/%E4`);
    // "%E4" is 3 characters, so it fails max(2) validation — a 4xx, not a 500.
    expect(res.status).toBe(406);
  });
});
