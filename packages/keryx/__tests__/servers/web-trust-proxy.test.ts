import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { api, config } from "../../api";
import { type Action, HTTP_METHOD } from "../../classes/Action";
import type { Connection } from "../../classes/Connection";
import { useTestServer } from "./../setup";

const getUrl = useTestServer();

const original = config.server.web.trustProxy;

beforeAll(() => {
  const clientIpAction = {
    name: "test:clientIp",
    inputs: z.object({}),
    web: { route: "/test/client-ip", method: HTTP_METHOD.GET },
    run: async (_params: object, connection: Connection) => ({
      identifier: connection.identifier,
    }),
  } as unknown as Action;
  api.actions.actions.push(clientIpAction);
});

afterEach(() => {
  config.server.web.trustProxy = original;
});

async function fetchIdentifier(forwardedFor?: string) {
  const res = await fetch(getUrl() + "/api/test/client-ip", {
    headers: forwardedFor ? { "X-Forwarded-For": forwardedFor } : {},
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { identifier: string };
  return body.identifier;
}

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

describe("config.server.web.trustProxy", () => {
  test("defaults to false", () => {
    expect(original).toBe(false);
  });

  test("ignores X-Forwarded-For by default", async () => {
    const identifier = await fetchIdentifier("203.0.113.5");
    expect(LOOPBACK).toContain(identifier);
  });

  test("uses the right-most X-Forwarded-For entry when true", async () => {
    config.server.web.trustProxy = true;
    expect(await fetchIdentifier("1.1.1.1, 203.0.113.5")).toBe("203.0.113.5");
  });

  test("uses the socket address when no X-Forwarded-For is sent", async () => {
    config.server.web.trustProxy = true;
    expect(LOOPBACK).toContain(await fetchIdentifier());
  });

  test("counts hops from the right", async () => {
    config.server.web.trustProxy = 2;
    expect(await fetchIdentifier("1.1.1.1, 203.0.113.5, 10.0.0.2")).toBe(
      "203.0.113.5",
    );
  });

  test("skips trusted proxy ranges", async () => {
    config.server.web.trustProxy = ["127.0.0.0/8", "::1", "10.0.0.0/8"];
    expect(await fetchIdentifier("1.1.1.1, 203.0.113.5, 10.0.0.2")).toBe(
      "203.0.113.5",
    );
  });

  test("ignores X-Forwarded-For when the peer isn't a trusted proxy", async () => {
    config.server.web.trustProxy = ["10.0.0.0/8"];
    expect(LOOPBACK).toContain(await fetchIdentifier("203.0.113.5"));
  });

  test("the resolved IP is passed to request hooks", async () => {
    config.server.web.trustProxy = true;
    const hooksInitializer = api.initializers.find((i) => i.name === "hooks");
    // @ts-expect-error -- reaching into the hooks initializer's private hook list to clean up
    const beforeHooks: unknown[] = hooksInitializer.webBeforeRequest;
    const seen: string[] = [];
    api.hooks.web.beforeRequest((_req, ctx) => {
      seen.push(ctx.ip);
    });
    try {
      await fetch(getUrl() + "/api/status", {
        headers: { "X-Forwarded-For": "203.0.113.9" },
      });
    } finally {
      beforeHooks.length = 0;
    }
    expect(seen).toEqual(["203.0.113.9"]);
  });
});
