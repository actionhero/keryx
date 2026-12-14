export type OAuthClient = {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
  /**
   * OpenID Connect `application_type` (`"web"` | `"native"`), declared at
   * registration per MCP 2026-07-28 / SEP-837 so the authorization server does
   * not misclassify native/CLI clients as web clients. Defaults to `"web"`.
   */
  application_type?: "web" | "native";
};

/**
 * The id of the user an OAuth grant belongs to: whatever the app's login,
 * signup, or session action returned as `user.id`. A number for serial keys, or
 * a string for UUIDs and prefixed ids (`usr_…`).
 */
export type OAuthUserId = string | number;

export type AuthCode = {
  clientId: string;
  userId: OAuthUserId;
  /** The client's `client_name` at authorization, copied onto the tokens. */
  clientName?: string;
  codeChallenge: string;
  redirectUri: string;
};

export type TokenData = {
  userId: OAuthUserId;
  clientId: string;
  /** The client's `client_name` when the token was issued, if it gave one. */
  clientName?: string;
  scopes: string[];
  refreshToken?: string;
};

export type RefreshTokenData = {
  userId: OAuthUserId;
  clientId: string;
  /** The client's `client_name`, carried onto each refreshed access token. */
  clientName?: string;
  scopes: string[];
  accessToken: string;
};

/**
 * A pending consent decision, stored under `oauth:consent:<token>` while the
 * consent screen is open. The token is consumed once, and the decision only
 * counts when the browser posting it still holds `sessionId` and posts the
 * same OAuth parameters the screen was rendered for.
 */
export type ConsentRecord = {
  sessionId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
};

/** Route paths for the OAuth endpoints served by this framework. */
export const OAUTH_PATHS = {
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  introspect: "/oauth/introspect",
  revoke: "/oauth/revoke",
} as const;

/** Well-known metadata paths (RFC 8414 + RFC 9728). */
export const OAUTH_WELL_KNOWN_PATHS = {
  authorizationServer: "/.well-known/oauth-authorization-server",
  protectedResource: "/.well-known/oauth-protected-resource",
} as const;
