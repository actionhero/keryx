import { randomUUID } from "crypto";
import { api } from "../../api";
import type { Action, OAuthActionResponse } from "../../classes/Action";
import { CONNECTION_TYPE, Connection } from "../../classes/Connection";
import { config } from "../../config";
import { redirectUrisMatch } from "../oauth";
import {
  type AuthPageParams,
  type OAuthTemplates,
  renderAuthPage,
  renderConsentPage,
} from "../oauthTemplates";
import {
  isClientIdMetadataDocumentUrl,
  resolveClientIdMetadataDocument,
} from "./cimd";
import { clientKey, codeKey, consentKey } from "./keys";
import type {
  AuthCode,
  ConsentRecord,
  OAuthClient,
  OAuthUserId,
} from "./types";

/** OAuth protocol fields that should not be forwarded to login/signup actions. */
const OAUTH_FIELDS = new Set([
  "mode",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "response_type",
  "state",
]);

function findAuthActions() {
  return {
    loginAction: api.actions.actions.find((a: Action) => a.mcp?.isLoginAction),
    signupAction: api.actions.actions.find(
      (a: Action) => a.mcp?.isSignupAction,
    ),
  };
}

function findSessionAction(): Action | undefined {
  return api.actions.actions.find((a: Action) => a.mcp?.isSessionAction);
}

/**
 * Resolve the client behind a `client_id`.
 *
 * A URL-formatted identifier is a Client ID Metadata Document (MCP 2026-07-28 /
 * SEP-991) and is fetched from its own origin; anything else is looked up as a
 * client registered through `/oauth/register` (RFC 7591).
 *
 * @param clientId - The raw `client_id` from the authorization request.
 * @returns The client, or a reason it could not be resolved. The reason is safe
 *   to render on the authorization page.
 */
async function resolveClient(
  clientId: string,
): Promise<{ client: OAuthClient } | { error: string }> {
  if (isClientIdMetadataDocumentUrl(clientId)) {
    return resolveClientIdMetadataDocument(clientId);
  }
  const raw = await api.redis.redis.get(clientKey(clientId));
  if (!raw) return { error: "Unknown client" };
  return { client: JSON.parse(raw) as OAuthClient };
}

/**
 * Check an authorization request before anything is shown or issued: the
 * client resolves, the redirect URI is one it registered, and it uses PKCE with
 * S256 (and, on the consent path, asks for a code with a challenge). Only after
 * this passes may the server redirect to `redirect_uri`, even to report an
 * error.
 *
 * @param params - The request's OAuth parameters.
 * @param strict - Also require `response_type=code` and a `code_challenge`.
 *   The login/signup form path has never checked these, and still doesn't.
 * @returns The client, or an error safe to render on the page.
 */
async function validateAuthorizeRequest(
  params: AuthPageParams,
  strict: boolean,
): Promise<{ client: OAuthClient } | { error: string }> {
  const resolved = await resolveClient(params.clientId);
  if ("error" in resolved) return resolved;
  const uriMatch = resolved.client.redirect_uris.some((registered) =>
    redirectUrisMatch(registered, params.redirectUri),
  );
  if (!uriMatch) return { error: "Invalid redirect URI" };
  if (strict && params.responseType !== "code") {
    return { error: "response_type must be code" };
  }
  if (params.codeChallengeMethod !== "S256") {
    return { error: "code_challenge_method must be S256" };
  }
  if (strict && !params.codeChallenge) {
    return { error: "code_challenge is required" };
  }
  return resolved;
}

/** The OAuth parameters of an authorization request, from a query or a form. */
function authPageParams(
  get: (name: string) => string | null | undefined,
): AuthPageParams {
  return {
    clientId: get("client_id") ?? "",
    redirectUri: get("redirect_uri") ?? "",
    codeChallenge: get("code_challenge") ?? "",
    codeChallengeMethod: get("code_challenge_method") ?? "",
    responseType: get("response_type") ?? "",
    state: get("state") ?? "",
    error: "",
  };
}

/** The session id in the request's session cookie, if it has one. */
function sessionCookie(req: Request): string | undefined {
  const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
  return cookies.get(config.session.cookieName) || undefined;
}

/**
 * Ask the app's session action (`mcp.isSessionAction`) who is signed in to
 * this browser. It runs on a web connection carrying the request's session, so
 * the app's own session middleware applies. Only an existing session is
 * loaded: a request without one never creates one.
 *
 * @param action - The session action.
 * @param sessionId - The session id from the request's cookie.
 * @param ip - The client's IP, as the connection's identifier.
 * @returns The signed-in user, or `null` when nobody is (including when the
 *   action errors or returns no `user`).
 */
async function runSessionAction(
  action: Action,
  sessionId: string,
  ip: string,
): Promise<OAuthActionResponse["user"] | null> {
  const connection = new Connection(
    CONNECTION_TYPE.WEB,
    ip,
    randomUUID(),
    undefined,
    sessionId,
  );
  try {
    const session = await api.session.load(connection);
    if (!session) return null;
    connection.session = session;
    connection.sessionLoaded = true;
    const { response, error } = await connection.act(action.name, {});
    if (error) return null;
    const user = (response as Partial<OAuthActionResponse> | undefined)?.user;
    if (!user || user.id === undefined || user.id === null || user.id === "") {
      return null;
    }
    return user;
  } finally {
    connection.destroy();
  }
}

/** The signed-in user and their session id, or `null` when nobody is signed in. */
async function signedInUser(
  action: Action,
  req: Request,
  ip: string,
): Promise<{ sessionId: string; user: OAuthActionResponse["user"] } | null> {
  const sessionId = sessionCookie(req);
  if (!sessionId) return null;
  const user = await runSessionAction(action, sessionId, ip);
  return user ? { sessionId, user } : null;
}

/** Store a single-use consent token for this session and request. */
async function createConsentToken(
  sessionId: string,
  params: AuthPageParams,
): Promise<string> {
  const token = randomUUID();
  const record: ConsentRecord = {
    sessionId,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    state: params.state,
  };
  await api.redis.redis.set(
    consentKey(token),
    JSON.stringify(record),
    "EX",
    config.server.mcp.oauthCodeTtl,
  );
  return token;
}

/**
 * Store an authorization code and redirect to the client with it (RFC 6749
 * §4.1.2), advertising the issuer so the client can detect mix-up attacks
 * (RFC 9207).
 *
 * A top-level 302 is required for browser-based MCP connectors (e.g.
 * claude.ai): their callback is served with X-Frame-Options/frame-ancestors, so
 * any attempt to reach it from an iframe or sub-context is blocked by the
 * browser and the code never arrives — a silent failure. A plain 302 also can't
 * be blocked by CSP or popup rules and works equally for localhost CLI
 * callbacks.
 */
async function issueCode(
  params: AuthPageParams,
  client: OAuthClient,
  userId: OAuthUserId,
  origin: string,
): Promise<Response> {
  const code = randomUUID();
  const codeData: AuthCode = {
    clientId: params.clientId,
    userId,
    ...(client.client_name ? { clientName: client.client_name } : {}),
    codeChallenge: params.codeChallenge,
    redirectUri: params.redirectUri,
  };

  await api.redis.redis.set(
    codeKey(code),
    JSON.stringify(codeData),
    "EX",
    config.server.mcp.oauthCodeTtl,
  );

  const redirectUrl = new URL(params.redirectUri);
  redirectUrl.searchParams.set("code", code);
  redirectUrl.searchParams.set("iss", origin);
  if (params.state) redirectUrl.searchParams.set("state", params.state);
  return redirect(redirectUrl);
}

/** Redirect to the (already-validated) redirect URI with an OAuth error. */
function redirectWithError(
  params: AuthPageParams,
  error: string,
  origin: string,
): Response {
  const redirectUrl = new URL(params.redirectUri);
  redirectUrl.searchParams.set("error", error);
  redirectUrl.searchParams.set("iss", origin);
  if (params.state) redirectUrl.searchParams.set("state", params.state);
  return redirect(redirectUrl);
}

function redirect(url: URL): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: url.toString(), "Cache-Control": "no-store" },
  });
}

/**
 * Render the OAuth authorize page (GET).
 *
 * Without a session action (`mcp.isSessionAction`), this renders the login and
 * signup form. The client is resolved only so the page can name who is
 * asking; the POST is what enforces the client and its redirect URIs, so an
 * unresolvable `client_id` can never yield an authorization code.
 *
 * With a session action, the request is validated first (an invalid one gets
 * the error page, never a redirect). A signed-in user then sees the consent
 * screen. A signed-out one is sent to `config.server.mcp.oauthSignInUrl` with
 * this authorize URL as the `return` query parameter, or shown the login and
 * signup form when no sign-in URL is set.
 *
 * @param url - The full authorize URL, carrying the OAuth query parameters.
 * @param templates - Loaded OAuth HTML templates.
 * @param context - The request around the URL. `req` carries the browser
 *   session cookie (without it, nobody counts as signed in); `origin` is this
 *   server's externally-visible origin, used to build the absolute `return`
 *   URL for the sign-in page (defaults to the URL's own origin); `ip` is the
 *   session action's connection identifier.
 * @returns The rendered page, or a redirect to sign in.
 */
export async function handleAuthorizeGet(
  url: URL,
  templates: OAuthTemplates,
  context: { req?: Request; origin?: string; ip?: string } = {},
): Promise<Response> {
  const origin = context.origin ?? url.origin;
  const ip = context.ip ?? "unknown";
  const params = authPageParams((name) => url.searchParams.get(name));
  const sessionAction = findSessionAction();

  if (!sessionAction) {
    const resolved = params.clientId
      ? await resolveClient(params.clientId)
      : { error: "" };
    params.clientName =
      "client" in resolved ? resolved.client.client_name : undefined;
    return renderAuthPage(params, templates, findAuthActions());
  }

  const validated = await validateAuthorizeRequest(params, true);
  if ("error" in validated) {
    params.error = validated.error;
    return renderAuthPage(params, templates, findAuthActions());
  }
  params.clientName = validated.client.client_name;

  const signedIn = context.req
    ? await signedInUser(sessionAction, context.req, ip)
    : null;
  if (signedIn) {
    const consentToken = await createConsentToken(signedIn.sessionId, params);
    return renderConsentPage(
      { ...params, consentToken, userName: signedIn.user.name },
      templates,
    );
  }

  const signInUrl = config.server.mcp.oauthSignInUrl;
  if (signInUrl) {
    const target = new URL(signInUrl, origin);
    target.searchParams.set("return", `${origin}${url.pathname}${url.search}`);
    return redirect(target);
  }
  return renderAuthPage(params, templates, findAuthActions());
}

/**
 * Run the registered login or signup action inside an ephemeral OAuth
 * connection and return the authenticated user id. Returns an error string if
 * the action is not configured or the action itself returned an error.
 */
async function runAuthAction(
  mode: "signup" | "login",
  fields: Record<string, string>,
): Promise<{ userId: OAuthUserId } | { error: string }> {
  const isSignup = mode === "signup";
  const action = api.actions.actions.find((a: Action) =>
    isSignup ? a.mcp?.isSignupAction : a.mcp?.isLoginAction,
  );
  if (!action) {
    return {
      error: isSignup
        ? "No signup action configured"
        : "No login action configured",
    };
  }

  const actionParams: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!OAUTH_FIELDS.has(key)) actionParams[key] = value;
  }

  const connection = new Connection(
    CONNECTION_TYPE.OAUTH,
    isSignup ? "oauth-signup" : "oauth-login",
  );
  try {
    const { response, error } = await connection.act(action.name, actionParams);
    if (error) return { error: error.message };
    return { userId: (response as OAuthActionResponse).user.id };
  } finally {
    connection.destroy();
  }
}

/**
 * Handle a consent decision posted from the consent screen (`mode=consent`).
 *
 * The request is validated again, then the consent token is consumed: it must
 * exist, belong to the session in the request's cookie, and match the posted
 * client, redirect URI, code challenge, and state. The session action must
 * still report a signed-in user. Approving issues a code; denying redirects
 * with `error=access_denied`.
 */
async function handleConsentPost(
  req: Request,
  fields: Record<string, string>,
  params: AuthPageParams,
  templates: OAuthTemplates,
  origin: string,
  ip: string,
): Promise<Response> {
  const renderError = (error: string) => {
    params.error = error;
    return renderAuthPage(params, templates, findAuthActions());
  };

  const sessionAction = findSessionAction();
  if (!sessionAction) return renderError("Consent is not configured");

  const validated = await validateAuthorizeRequest(params, true);
  if ("error" in validated) return renderError(validated.error);
  params.clientName = validated.client.client_name;

  const consentToken = fields.consent_token ?? "";
  const raw = consentToken
    ? await api.redis.redis.getdel(consentKey(consentToken))
    : null;
  const record = raw ? (JSON.parse(raw) as ConsentRecord) : null;
  const sessionId = sessionCookie(req);
  if (
    !record ||
    !sessionId ||
    record.sessionId !== sessionId ||
    record.clientId !== params.clientId ||
    record.redirectUri !== params.redirectUri ||
    record.codeChallenge !== params.codeChallenge ||
    record.state !== params.state
  ) {
    return renderError(
      "This request expired or was already answered. Start again from the app.",
    );
  }

  const user = await runSessionAction(sessionAction, sessionId, ip);
  if (!user) return renderError("You're signed out. Start again from the app.");

  if (fields.decision !== "approve") {
    return redirectWithError(params, "access_denied", origin);
  }
  return issueCode(params, validated.client, user.id, origin);
}

/**
 * Handle the OAuth authorize form POST: a consent decision (`mode=consent`),
 * or a sign-in / sign-up through the login and signup actions.
 *
 * @param req - The incoming form POST request.
 * @param templates - Loaded OAuth HTML templates for re-rendering the auth page on error.
 * @param origin - The externally-visible origin of this authorization server. Used
 *   as the `iss` (issuer) value on the authorization-code redirect per RFC 9207
 *   (MCP 2026-07-28 / SEP-2468); matches the `issuer` advertised in AS metadata.
 * @param ip - The client's IP, used as the session action's connection identifier.
 */
export async function handleAuthorizePost(
  req: Request,
  templates: OAuthTemplates,
  origin: string,
  ip = "unknown",
): Promise<Response> {
  let fields: Record<string, string>;
  try {
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const text = await req.text();
      const params = new URLSearchParams(text);
      fields = Object.fromEntries(params.entries());
    } else {
      const form = await req.formData();
      fields = {};
      form.forEach((value, key) => {
        fields[key] = String(value);
      });
    }
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const oauthParams = authPageParams((name) => fields[name]);

  if (fields.mode === "consent") {
    return handleConsentPost(req, fields, oauthParams, templates, origin, ip);
  }

  const authActions = findAuthActions();
  const renderError = (error: string) => {
    oauthParams.error = error;
    return renderAuthPage(oauthParams, templates, authActions);
  };

  const validated = await validateAuthorizeRequest(oauthParams, false);
  if ("error" in validated) return renderError(validated.error);
  const { client } = validated;
  oauthParams.clientName = client.client_name;

  const mode = fields.mode === "signup" ? "signup" : "login";
  const result = await runAuthAction(mode, fields);
  if ("error" in result) return renderError(result.error);

  return issueCode(oauthParams, client, result.userId, origin);
}
