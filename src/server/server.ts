/**
 * `legenda serve`: the one process that owns the database.
 *
 * It serves the web app, the JSON API the CLI and the curator use, and a stream of
 * changes so an open browser shows what the agent adds as it adds it.
 */
import type {Database} from 'bun:sqlite';
import type {Server} from 'bun';
import {AppError, EXIT_NOT_FOUND, EXIT_USAGE} from '../core/errors.ts';
import {nowIso} from '../core/time.ts';
import {callerForSession, callerForToken, createSession, endSession, SESSION_LIFETIME_SECONDS, type Caller} from '../db/auth.ts';
import {Ctx, type AppDeps} from '../db/context.ts';
import {EventHub, eventsSince, latestEventSeq} from '../db/events.ts';
import {getSetting} from '../db/settings.ts';
import {RateGates} from '../sources/rateGate.ts';
import type {Fetcher} from '../sources/types.ts';
import {handleApi} from './api.ts';
import {checkRequest, parseAllowedHosts} from './hostCheck.ts';
import {errorResponse, json, readBody} from './http.ts';
import homepage from '../web/index.html';

export const SESSION_COOKIE = 'legenda_session';
const KEEPALIVE_MS = 20_000;
/** How often an open event stream checks its caller still authenticates (revoked, or session expired). */
export const RECHECK_MS = 30_000;

export interface ServeOptions {
  db: Database;
  port?: number;
  hostname?: string;
  now?: () => string;
  fetcher?: Fetcher;
  gates?: RateGates;
  development?: boolean;
  /** The data folder, so `whoami` can say whether the daily backup has stopped. Without it, it says nothing. */
  dataDir?: string;
  /** Background work (the poller, backups). Off in tests, which drive it themselves. */
  background?: (deps: AppDeps) => () => void;
  /** Where failed API requests are reported. Off unless given. */
  log?: (line: string) => void;
  /** How often an open event stream re-checks its caller; tests shorten it. Default RECHECK_MS. */
  recheckMs?: number;
}

export interface RunningServer {
  server: Server<undefined>;
  hub: EventHub;
  deps: AppDeps;
  url: string;
  stop(): Promise<void>;
}

function cookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

function callerOf(db: Database, request: Request, now: () => string): Caller | undefined {
  const auth = request.headers.get('authorization');
  if (auth !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return match === null ? undefined : callerForToken(db, match[1]!.trim());
  }
  const session = cookie(request, SESSION_COOKIE);
  return session === undefined ? undefined : callerForSession(db, session, now());
}

const unauthorized = () =>
  errorResponse(new AppError('not signed in: send "Authorization: Bearer <token>" (see "legenda token"), or sign in from a browser', EXIT_USAGE, {}, 401));

const sessionCookie = (value: string, maxAge: number) =>
  `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

/** A browser signs in once with a `you` token and keeps a session cookie. */
async function signIn(db: Database, request: Request, now: () => string): Promise<Response> {
  let token: unknown;
  try {
    token = (await readBody(request))['token'];
  } catch (error) {
    return errorResponse(error as AppError);
  }
  const caller = typeof token === 'string' ? callerForToken(db, token.trim()) : undefined;
  if (caller === undefined) return errorResponse(new AppError('that token is not known here', EXIT_NOT_FOUND, {}, 403));
  if (caller.actor !== 'you') return errorResponse(new AppError('the web app is for you; sign in with a "you" token, not an agent token', EXIT_USAGE, {}, 403));
  const session = createSession(db, now());
  return json({ok: true, actor: 'you'}, 200, {'set-cookie': sessionCookie(session, SESSION_LIFETIME_SECONDS)});
}

/** `stillAllowed` is asked every `recheckMs`; once it says no, the stream says why and closes. */
function eventStream(db: Database, hub: EventHub, request: Request, stillAllowed: () => boolean, recheckMs: number): Response {
  const encoder = new TextEncoder();
  const lastSeen = Number(request.headers.get('last-event-id') ?? new URL(request.url).searchParams.get('since') ?? NaN);
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      send(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({seq: latestEventSeq(db)})}\n\n`);
      if (Number.isInteger(lastSeen)) {
        for (const event of eventsSince(db, lastSeen)) send(`id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`);
      }
      const unsubscribe = hub.subscribe(event => send(`id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`));
      const keepalive = setInterval(() => send(': keepalive\n\n'), KEEPALIVE_MS);
      const recheck = setInterval(() => {
        if (stillAllowed()) return;
        send('event: signed-out\ndata: {}\n\n');
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      }, recheckMs);
      cleanup = () => {
        unsubscribe();
        clearInterval(keepalive);
        clearInterval(recheck);
      };
      request.signal.addEventListener('abort', () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {headers: {'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive'}});
}

export function startServer(options: ServeOptions): RunningServer {
  const {db} = options;
  const now = options.now ?? nowIso;
  const hub = new EventHub();
  const deps: AppDeps = {db, hub, now, fetcher: options.fetcher ?? ((url, init) => fetch(url, init)), gates: options.gates ?? new RateGates(), ...(options.dataDir === undefined ? {} : {dataDir: options.dataDir, startedAt: now()})};

  // Every request is checked before it is routed (see hostCheck.ts). allowed_hosts is
  // read per request, so `legenda settings set allowed_hosts …` applies at once. The
  // static web app bundle at "/" is served by Bun directly and carries no data.
  const guard =
    (handler: (request: Request) => Response | Promise<Response>) =>
    (request: Request): Response | Promise<Response> => {
      const refused = checkRequest(request, server.port ?? 0, parseAllowedHosts(getSetting(db, 'allowed_hosts')));
      return refused === undefined ? handler(request) : errorResponse(new AppError(refused, EXIT_USAGE, {}, 403));
    };

  const server = Bun.serve({
    port: options.port ?? 7778,
    hostname: options.hostname ?? '127.0.0.1',
    development: options.development ?? false,
    routes: {
      '/': homepage,
      '/api/session': {
        GET: guard(request => {
          const caller = callerOf(db, request, now);
          return caller === undefined ? unauthorized() : json({ok: true, actor: caller.actor});
        }),
        POST: guard(request => signIn(db, request, now)),
        DELETE: guard(request => {
          const session = cookie(request, SESSION_COOKIE);
          if (session !== undefined) endSession(db, session);
          return json({ok: true}, 200, {'set-cookie': sessionCookie('', 0)});
        }),
      },
      '/api/events': guard(request => {
        if (callerOf(db, request, now) === undefined) return unauthorized();
        server.timeout(request, 0);
        return eventStream(db, hub, request, () => callerOf(db, request, now) !== undefined, options.recheckMs ?? RECHECK_MS);
      }),
      '/api/*': guard(async request => {
        const caller = callerOf(db, request, now);
        if (caller === undefined) return unauthorized();
        const url = new URL(request.url);
        const response = await handleApi(new Ctx(deps, caller.actor), request, url, options.log);
        return response ?? errorResponse(new AppError(`no such endpoint: ${request.method} ${url.pathname}`, EXIT_NOT_FOUND));
      }),
    },
    fetch: guard(() => new Response('Not found', {status: 404})),
  });

  const stopBackground = options.background?.(deps);

  return {
    server,
    hub,
    deps,
    url: server.url.toString().replace(/\/$/, ''),
    async stop() {
      stopBackground?.();
      await server.stop(true);
    },
  };
}
