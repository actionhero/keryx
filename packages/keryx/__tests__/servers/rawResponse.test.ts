import { beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { api } from "../../api";
import { type Action, HTTP_METHOD } from "../../classes/Action";
import { CONNECTION_TYPE, Connection } from "../../classes/Connection";
import { config } from "../../config";
import { useTestServer } from "../setup";

/**
 * A raw `Response` returned from an action must get the same standard headers as a JSON
 * response: session cookie, CORS, security headers, correlation ID (#594).
 */

const getUrl = useTestServer({ clearRedis: true });

beforeAll(() => {
  const signInRedirect: Action = {
    name: "test:raw:signin-redirect",
    description: "updates the session, then redirects",
    inputs: z.object({}),
    web: { route: "/test/raw/signin-redirect", method: HTTP_METHOD.GET },
    run: async (_params: unknown, connection?: Connection) => {
      await connection!.updateSession({ userId: 1 });
      return new Response(null, { status: 302, headers: { Location: "/" } });
    },
  } as Action;

  const ownHeaders: Action = {
    name: "test:raw:own-headers",
    description: "sets its own cookie and overrides a security header",
    inputs: z.object({}),
    web: { route: "/test/raw/own-headers", method: HTTP_METHOD.GET },
    run: async () => {
      const headers = new Headers({
        "Content-Type": "text/plain",
        "X-Frame-Options": "SAMEORIGIN",
      });
      headers.append("Set-Cookie", "theme=dark; Path=/");
      return new Response("hello", { status: 201, headers });
    },
  } as Action;

  const ownSessionCookie: Action = {
    name: "test:raw:own-session-cookie",
    description: "sets the session cookie itself",
    inputs: z.object({}),
    web: { route: "/test/raw/own-session-cookie", method: HTTP_METHOD.GET },
    run: async () =>
      new Response("bye", {
        headers: {
          "Set-Cookie": `${config.session.cookieName}=; Max-Age=0; Path=/`,
        },
      }),
  } as Action;

  const fileDownload: Action = {
    name: "test:raw:file",
    description: "returns a Bun.file() response",
    inputs: z.object({}),
    web: { route: "/test/raw/file", method: HTTP_METHOD.GET },
    run: async () => new Response(Bun.file(import.meta.path)),
  } as Action;

  api.actions.actions.push(
    signInRedirect,
    ownHeaders,
    ownSessionCookie,
    fileDownload,
  );
});

function sessionCookies(res: Response) {
  return res.headers
    .getSetCookie()
    .filter((c) => c.startsWith(`${config.session.cookieName}=`));
}

describe("raw Response passthrough headers", () => {
  test("a redirect after updateSession carries the session cookie", async () => {
    const res = await fetch(getUrl() + "/api/test/raw/signin-redirect", {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");

    const cookies = sessionCookies(res);
    expect(cookies.length).toBe(1);
    const sessionId = cookies[0]
      .split(";")[0]
      .slice(config.session.cookieName.length + 1);
    expect(sessionId.length).toBeGreaterThan(0);

    // The cookie points at the session the action just wrote.
    const reader = new Connection(CONNECTION_TYPE.WEB, "test", sessionId);
    try {
      const session = await api.session.load(reader);
      expect(session?.data).toEqual({ userId: 1 });
    } finally {
      reader.destroy();
    }
  });

  test("gets security, CORS, server-name, and correlation headers", async () => {
    const origin = "http://raw-response.test";
    const web = config.server.web;
    const correlation = web.correlationId;
    const originalOrigins = web.allowedOrigins;
    const originalTrustProxy = correlation.trustProxy;
    web.allowedOrigins = origin;
    correlation.trustProxy = true;
    let res: Response;
    try {
      res = await fetch(getUrl() + "/api/test/raw/signin-redirect", {
        redirect: "manual",
        headers: { Origin: origin, [correlation.header]: "raw-response-test" },
      });
    } finally {
      web.allowedOrigins = originalOrigins;
      correlation.trustProxy = originalTrustProxy;
    }
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-SERVER-NAME")).toBe(config.process.name);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res.headers.get(correlation.header)).toBe("raw-response-test");
  });

  test("keeps the action's own headers, status, and cookies", async () => {
    const res = await fetch(getUrl() + "/api/test/raw/own-headers");
    expect(res.status).toBe(201);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContain("theme=dark; Path=/");
    expect(sessionCookies(res).length).toBe(1);
    expect(await res.text()).toBe("hello");
  });

  test("does not add a second session cookie when the action set one", async () => {
    const res = await fetch(getUrl() + "/api/test/raw/own-session-cookie");
    const cookies = sessionCookies(res);
    expect(cookies).toEqual([
      `${config.session.cookieName}=; Max-Age=0; Path=/`,
    ]);
  });

  test("a Bun.file() response keeps its body and content type", async () => {
    const res = await fetch(getUrl() + "/api/test/raw/file");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).not.toBe("application/json");
    expect(res.headers.get("Content-Type")).toContain("javascript");
    expect(sessionCookies(res).length).toBe(1);
    expect(await res.text()).toBe(await Bun.file(import.meta.path).text());
  });
});
