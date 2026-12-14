import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { api } from "../../api";
import { Action } from "../../classes/Action";
import type { Connection } from "../../classes/Connection";
import { ErrorType, TypedError } from "../../classes/TypedError";
import { config } from "../../config";
import { base64UrlEncode } from "../../util/oauth";
import { serverUrl, useTestServer } from "../setup";

/**
 * `/oauth/authorize` with an app session action (`mcp.isSessionAction`): a
 * signed-in browser gets a consent screen, a signed-out one is sent to the
 * app's sign-in page, and the user id may be a string. Also covers the client
 * identity on MCP connections and tool annotations.
 */

const REDIRECT_URI = "http://localhost:9999/callback";
const SIGN_IN_URL = "https://app.example.com/sign-in";

/** Reports who is signed in, from the app's own session data (`who`, `name`). */
class SessionWho extends Action {
  constructor() {
    super({
      name: "test:consent-session",
      mcp: { isSessionAction: true },
    });
  }
  async run(_params: unknown, connection: Connection) {
    const data = connection.session?.data ?? {};
    if (!data.who) {
      throw new TypedError({
        message: "Not signed in",
        type: ErrorType.CONNECTION_SESSION_NOT_FOUND,
      });
    }
    return { user: { id: data.who as string, name: data.name as string } };
  }
}

/** Echoes the MCP connection's session data. */
class WhoAmI extends Action {
  constructor() {
    super({
      name: "test:consent-whoami",
      description: "Who is calling, and through which client",
      mcp: {
        tool: true,
        title: "Who am I",
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
    });
  }
  async run(_params: unknown, connection: Connection) {
    return { ...(connection.session?.data ?? {}) };
  }
}

const sessionAction = new SessionWho();
const whoAmI = new WhoAmI();

/** A browser session as the app's sign-in would leave it, and its cookie. */
async function browserSession(data: Record<string, unknown>) {
  const id = crypto.randomUUID();
  await api.redis.redis.set(
    `session:${id}`,
    JSON.stringify({
      id,
      cookieName: config.session.cookieName,
      createdAt: Date.now(),
      data,
    }),
    "EX",
    600,
  );
  return { id, cookie: `${config.session.cookieName}=${id}` };
}

async function registerClient(name = "Test Assistant"): Promise<string> {
  const res = await fetch(`${serverUrl()}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: name }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

async function pkce() {
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

function authorizeQuery(
  clientId: string,
  challenge: string,
  overrides: Record<string, string> = {},
) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    state: "xyz",
    ...overrides,
  });
}

function authorizeGet(query: URLSearchParams, cookie?: string) {
  return fetch(`${serverUrl()}/oauth/authorize?${query}`, {
    headers: cookie ? { Cookie: cookie } : {},
    redirect: "manual",
  });
}

function consentPost(fields: Record<string, string>, cookie?: string) {
  return fetch(`${serverUrl()}/oauth/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

/** Open the consent screen and return its consent token. */
async function openConsent(query: URLSearchParams, cookie: string) {
  const res = await authorizeGet(query, cookie);
  expect(res.status).toBe(200);
  const html = await res.text();
  const token = html.match(/name="consent_token" value="([^"]+)"/)?.[1];
  expect(token).toBeString();
  return { html, token: token!, res };
}

function decision(
  query: URLSearchParams,
  token: string,
  choice: "approve" | "deny",
) {
  return {
    ...Object.fromEntries(query.entries()),
    mode: "consent",
    consent_token: token,
    decision: choice,
  };
}

async function exchange(clientId: string, code: string, verifier: string) {
  const res = await fetch(`${serverUrl()}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string };
}

/** A JSON-RPC client for `/mcp` with a bearer token. */
function mcp(token: string) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  let id = 0;
  return async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${serverUrl()}${config.server.mcp.route}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const session = res.headers.get("mcp-session-id");
    if (session) {
      headers["mcp-session-id"] = session;
      headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION;
    }
    const text = await res.text();
    const data = text.includes("data:")
      ? (text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .at(-1)
          ?.slice(5) ?? "null")
      : text;
    // biome-ignore lint/suspicious/noExplicitAny: JSON-RPC results vary by method
    return JSON.parse(data) as { result?: any; error?: unknown };
  };
}

describe("OAuth authorize with a session action", () => {
  const originalRateLimit = config.rateLimit.enabled;
  const originalSignInUrl = config.server.mcp.oauthSignInUrl;

  beforeAll(() => {
    config.server.mcp.enabled = true;
    config.rateLimit.enabled = false;
  });

  useTestServer();

  beforeAll(() => {
    api.actions.actions.push(sessionAction, whoAmI);
  });

  afterEach(() => {
    config.server.mcp.oauthSignInUrl = originalSignInUrl;
  });

  afterAll(() => {
    config.server.mcp.enabled = false;
    config.rateLimit.enabled = originalRateLimit;
    for (const action of [sessionAction, whoAmI]) {
      const idx = api.actions.actions.indexOf(action);
      if (idx !== -1) api.actions.actions.splice(idx, 1);
    }
  });

  test("signed out: redirects to the sign-in URL with the authorize URL to return to", async () => {
    config.server.mcp.oauthSignInUrl = SIGN_IN_URL;
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = authorizeQuery(clientId, challenge);

    const res = await authorizeGet(query);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(SIGN_IN_URL);
    const back = new URL(location.searchParams.get("return")!);
    expect(back.pathname).toBe("/oauth/authorize");
    expect(back.searchParams.get("client_id")).toBe(clientId);
    expect(back.searchParams.get("code_challenge")).toBe(challenge);
    expect(back.searchParams.get("state")).toBe("xyz");

    // A cookie for a session that doesn't exist counts as signed out, and
    // isn't created.
    const ghost = crypto.randomUUID();
    const ghostRes = await authorizeGet(
      query,
      `${config.session.cookieName}=${ghost}`,
    );
    expect(ghostRes.status).toBe(302);
    expect(await api.redis.redis.get(`session:${ghost}`)).toBeNull();
  });

  test("signed out with no sign-in URL: shows the login form", async () => {
    config.server.mcp.oauthSignInUrl = "";
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const res = await authorizeGet(authorizeQuery(clientId, challenge));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Authorize Application");
    expect(html).not.toContain("consent_token");
  });

  test("an invalid request gets the error page, never a redirect", async () => {
    config.server.mcp.oauthSignInUrl = SIGN_IN_URL;
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const { cookie } = await browserSession({ who: "usr_1" });

    const invalid: Record<string, string>[] = [
      { redirect_uri: "https://evil.example.com/cb" },
      { client_id: "unknown-client" },
      { code_challenge_method: "plain" },
      { response_type: "token" },
    ];
    for (const overrides of invalid) {
      const res = await authorizeGet(
        authorizeQuery(clientId, challenge, overrides),
        cookie,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toContain('class="error"');
      expect(html).not.toContain("consent_token");
    }
  });

  test("signed in: shows the consent screen, unframeable and uncached", async () => {
    const clientId = await registerClient("Fancy <Assistant>");
    const { challenge } = await pkce();
    const { cookie, id } = await browserSession({
      who: "usr_abc123",
      name: "@alice",
    });
    const { html, token, res } = await openConsent(
      authorizeQuery(clientId, challenge),
      cookie,
    );

    expect(html).toContain("Fancy &lt;Assistant&gt;");
    expect(html).not.toContain("Fancy <Assistant>");
    expect(html).toContain("@alice");
    expect(html).toContain('value="approve"');
    expect(html).toContain('value="deny"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );

    const record = JSON.parse(
      (await api.redis.redis.get(`oauth:consent:${token}`))!,
    );
    expect(record).toEqual({
      sessionId: id,
      clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      state: "xyz",
    });
    const ttl = await api.redis.redis.ttl(`oauth:consent:${token}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(config.server.mcp.oauthCodeTtl);
  });

  test("approve → code → token → MCP tool call as a string user id, with the client's identity", async () => {
    const clientId = await registerClient("Test Assistant");
    const { challenge, verifier } = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const { cookie } = await browserSession({ who: "usr_abc123" });
    const { token } = await openConsent(query, cookie);

    const res = await consentPost(decision(query, token, "approve"), cookie);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(location.searchParams.get("iss")).toBeString();
    const code = location.searchParams.get("code")!;
    expect(code).toBeString();

    const tokens = await exchange(clientId, code, verifier);
    const stored = JSON.parse(
      (await api.redis.redis.get(`oauth:token:${tokens.access_token}`))!,
    );
    expect(stored.userId).toBe("usr_abc123");
    expect(stored.clientName).toBe("Test Assistant");

    const rpc = mcp(tokens.access_token);
    const init = await rpc("initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "consent-test-client", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    await rpc("notifications/initialized");

    const call = await rpc("tools/call", {
      name: "test-consent-whoami",
      arguments: {},
    });
    expect(call.result.isError).toBeFalsy();
    expect(call.result.structuredContent).toEqual({
      userId: "usr_abc123",
      oauthClientId: clientId,
      oauthClientName: "Test Assistant",
      mcpClientName: "consent-test-client",
    });

    // Refreshed tokens keep the client's name.
    const refreshed = await fetch(`${serverUrl()}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    const next = (await refreshed.json()) as { access_token: string };
    const nextStored = JSON.parse(
      (await api.redis.redis.get(`oauth:token:${next.access_token}`))!,
    );
    expect(nextStored).toMatchObject({
      userId: "usr_abc123",
      clientName: "Test Assistant",
    });
  });

  test("deny redirects with access_denied, the state, and the issuer", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const { cookie } = await browserSession({ who: "usr_1" });
    const { token } = await openConsent(query, cookie);

    const res = await consentPost(decision(query, token, "deny"), cookie);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(location.searchParams.get("iss")).toBeString();
    expect(location.searchParams.get("code")).toBeNull();
  });

  test("a consent token works once", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const { cookie } = await browserSession({ who: "usr_1" });
    const { token } = await openConsent(query, cookie);

    const first = await consentPost(decision(query, token, "approve"), cookie);
    expect(first.status).toBe(302);
    const again = await consentPost(decision(query, token, "approve"), cookie);
    expect(again.status).toBe(200);
    expect(again.headers.get("location")).toBeNull();
    expect(await again.text()).toContain("already answered");
  });

  test("a consent token from another session is refused", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const alice = await browserSession({ who: "usr_alice" });
    const mallory = await browserSession({ who: "usr_mallory" });
    const { token } = await openConsent(query, alice.cookie);

    for (const cookie of [mallory.cookie, undefined]) {
      const res = await consentPost(decision(query, token, "approve"), cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  test("a consent decision with tampered parameters is refused", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const other = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const { cookie } = await browserSession({ who: "usr_1" });

    const tampered: Record<string, string>[] = [
      { state: "other-state" },
      { code_challenge: other.challenge },
    ];
    for (const tamper of tampered) {
      const { token } = await openConsent(query, cookie);
      const res = await consentPost(
        { ...decision(query, token, "approve"), ...tamper },
        cookie,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }

    // A redirect URI the client never registered is refused outright.
    const { token } = await openConsent(query, cookie);
    const res = await consentPost(
      {
        ...decision(query, token, "approve"),
        redirect_uri: "https://evil.example.com/cb",
      },
      cookie,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  test("signing out before deciding is refused", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const query = authorizeQuery(clientId, challenge);
    const { cookie, id } = await browserSession({ who: "usr_1" });
    const { token } = await openConsent(query, cookie);
    await api.redis.redis.del(`session:${id}`);

    const res = await consentPost(decision(query, token, "approve"), cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("signed out");
  });

  test("without a session action, a signed-in browser still gets the login form", async () => {
    config.server.mcp.oauthSignInUrl = SIGN_IN_URL;
    const idx = api.actions.actions.indexOf(sessionAction);
    api.actions.actions.splice(idx, 1);
    try {
      const clientId = await registerClient();
      const { challenge } = await pkce();
      const query = authorizeQuery(clientId, challenge);
      const { cookie } = await browserSession({ who: "usr_1" });

      const res = await authorizeGet(query, cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Authorize Application");
      expect(html).not.toContain("consent_token");

      const consent = await consentPost(
        decision(query, "anything", "approve"),
        cookie,
      );
      expect(consent.status).toBe(200);
      expect(consent.headers.get("location")).toBeNull();
    } finally {
      api.actions.actions.push(sessionAction);
    }
  });

  test("tools/list carries the tool's title and annotations", async () => {
    const token = crypto.randomUUID();
    await api.redis.redis.set(
      `oauth:token:${token}`,
      JSON.stringify({ userId: "usr_1", clientId: "c", scopes: [] }),
      "EX",
      60,
    );
    const rpc = mcp(token);
    await rpc("initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "list-test", version: "1" },
    });
    await rpc("notifications/initialized");
    const list = await rpc("tools/list");
    const tool = list.result.tools.find(
      (t: { name: string }) => t.name === "test-consent-whoami",
    );
    expect(tool.title).toBe("Who am I");
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
    });
  });
});
