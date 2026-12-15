import { randomUUID } from "crypto";
import { api, Connection } from "../api";
import { Initializer } from "../classes/Initializer";
import { config } from "../config";

const namespace = "session";
const prefix = `${namespace}` as const;

export interface SessionData<
  T extends Record<string, any> = Record<string, any>,
> {
  id: string;
  cookieName: typeof config.session.cookieName;
  createdAt: number;
  data: T;
}

function getKey(sessionId: Connection["sessionId"]) {
  return `${prefix}:${sessionId}`;
}

function getRotatedKey(sessionId: Connection["sessionId"]) {
  return `${prefix}-rotated:${sessionId}`;
}

/**
 * Load a session from Redis by session ID. Refreshes the TTL on access.
 *
 * @param connection - The connection whose session to load.
 * @returns The parsed session data, or `null` if no session exists.
 */
async function load<T extends Record<string, any>>(connection: Connection) {
  const key = getKey(connection.sessionId);
  const data = await api.redis.redis.get(key);
  if (!data) return null;
  await api.redis.redis.expire(key, config.session.ttl);
  return JSON.parse(data) as SessionData<T>;
}

/**
 * Create a new session in Redis for the given connection.
 *
 * @param connection - The connection to create a session for.
 * @param data - Initial session data. Defaults to `{}`.
 * @returns The newly created `SessionData` object.
 */
async function create<T extends Record<string, any>>(
  connection: Connection,
  data = {} as T,
) {
  const key = getKey(connection.sessionId);

  const sessionData: SessionData<T> = {
    id: connection.sessionId,
    cookieName: config.session.cookieName,
    createdAt: new Date().getTime(),
    data,
  };

  await api.redis.redis.set(key, JSON.stringify(sessionData));
  await api.redis.redis.expire(key, config.session.ttl);
  return sessionData;
}

/**
 * Merge new data into an existing session and persist to Redis. Refreshes the TTL.
 *
 * @param session - The existing session object to update.
 * @param data - Partial data to shallow-merge into `session.data`.
 * @returns The updated `session.data`.
 */
async function update<T extends Record<string, any>>(
  session: SessionData<T>,
  data: Record<string, any>,
) {
  const key = getKey(session.id);
  session.data = { ...session.data, ...data };
  await api.redis.redis.set(key, JSON.stringify(session));
  await api.redis.redis.expire(key, config.session.ttl);
  return session.data;
}

/**
 * Regenerate the session ID for a connection to prevent session fixation attacks.
 * Creates a new session with a fresh UUID, copies existing data, deletes the old
 * session key from Redis, and updates the connection's IDs so the next response
 * sets a new cookie value.
 *
 * @param connection - The connection whose session to regenerate.
 * @returns The session data under the new ID, or `null` if no session existed.
 */
async function regenerate<T extends Record<string, any>>(
  connection: Connection,
) {
  const oldSessionId = connection.sessionId;
  const oldKey = getKey(oldSessionId);
  const newSessionId = randomUUID();
  const newKey = getKey(newSessionId);

  const raw = await api.redis.redis.get(oldKey);
  if (!raw) return null;

  const sessionData = JSON.parse(raw) as SessionData<T>;
  sessionData.id = newSessionId;

  await api.redis.redis.set(newKey, JSON.stringify(sessionData));
  await api.redis.redis.expire(newKey, config.session.ttl);
  await api.redis.redis.del(oldKey);
  // Remember that the old ID was rotated away, so responses to requests that were
  // already in flight with the old cookie don't set it again (see `wasRotated`).
  await api.redis.redis.set(
    getRotatedKey(oldSessionId),
    newSessionId,
    "EX",
    config.session.ttl,
  );

  // Update the connection map when connection.id tracks the session cookie
  const oldId = connection.id;
  if (oldId === oldSessionId) {
    api.connections.connections.delete(oldId);
    connection.id = newSessionId;
    api.connections.connections.set(newSessionId, connection);
  }
  connection.sessionId = newSessionId;
  connection.session = sessionData as SessionData<T>;

  return connection.session;
}

/**
 * Whether a session ID was rotated away by {@link regenerate}. The web server checks
 * this before echoing a request's session cookie back, so a request that was in flight
 * with the old cookie while another request signed in can't overwrite the new cookie
 * with the old, signed-out ID. The marker lasts as long as a session (`config.session.ttl`).
 *
 * @param sessionId - The session ID the request arrived with.
 * @returns `true` if the ID was replaced by `regenerate()` within the session TTL.
 */
async function wasRotated(sessionId: Connection["sessionId"]) {
  return (await api.redis.redis.exists(getRotatedKey(sessionId))) > 0;
}

/**
 * Delete a session from Redis.
 *
 * @param connection - The connection whose session to destroy.
 * @returns `true` if a session was deleted, `false` if none existed.
 */
async function destroy(connection: Connection) {
  const key = getKey(connection.sessionId);
  const response = await api.redis.redis.del(key);
  return response > 0;
}

declare module "keryx" {
  export interface API {
    [namespace]: Awaited<ReturnType<Session["initialize"]>>;
  }
}

export class Session extends Initializer {
  constructor() {
    super(namespace);
    this.dependsOn = ["redis"];
  }

  async initialize() {
    return {
      load,
      create,
      update,
      regenerate,
      wasRotated,
      destroy,
    };
  }
}
