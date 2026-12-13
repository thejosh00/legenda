# legenda — architecture

Last checked against: `8711445` + R47 (token revoke, session lifetime) on 2026-12-13

## Purpose and boundaries

A personal "what to watch or read next" list for videos, papers and internal docs, for one
person per instance. The app polls what you follow and stores, dedupes and enforces; once a day
the curator skill, run by otto, adds a few finds with reasons and learns from your reactions.

**Out of scope:** AI inside the app; credentials for private systems (the agent reads docs with
its own tools); writing to any source; storing page bodies, PDFs or video; more than one user per
instance; sync between instances (`PLAN.md` §12).

## Components and data flow

```mermaid
flowchart LR
  user[You, browser] -->|session cookie| server[legenda serve]
  you2[You, CLI] -->|you token| server
  otto[otto run: legenda-curate] -->|launcher sets the curator's data dir| cli[legenda CLI --json]
  cli -->|agent token, HTTP| server
  server --> db[(sqlite, WAL)]
  server -->|poller, injected Fetcher| web[(YouTube, Semantic Scholar, arXiv)]
  otto -.->|its own read-only tools| docs[(docs system)]
```

| Component | Where | Does |
|---|---|---|
| CLI | `src/cli.ts`, `src/commands/`, `src/client.ts` | `serve`, `service`, `token`, `login` run locally; every other command is one HTTP call |
| Server | `src/server/server.ts` | Bun.serve: web bundle at "/", the JSON API, an event stream for open browsers |
| Request guard | `src/server/hostCheck.ts` | Host/Origin check before every route except "/", whose page bundle carries no data and is served unguarded (`src/server/server.ts`); self-contained to copy |
| API router | `src/server/api.ts`, `src/server/routes/` | Routes marked user-only or agent-only are refused in one place |
| Background | `src/server/background.ts` | Polls due follows every 5 min, expires stale intake, daily backup |
| Data layer | `src/db/` | Schema, migrations, auth, caps, events; writes run in one transaction |
| Pure core | `src/core/` | Parsing, the envelope and exit codes (`src/core/errors.ts`), the agent contract text |
| Sources | `src/sources/` | One adapter per source behind one interface; disabled sources are invisible |
| Web app | `src/web/` | React 19, bundled by Bun from `src/web/index.html` |
| Service | `src/local/service.ts` | launchd agent per instance (macOS) |
| Curator skill | `skills/legenda-curate/SKILL.md`, `skills/legenda-curate/check.sh` | All judgement; check script wakes it only when the queue runs low |
| Installer | `install.sh` | bun install + bun link, optionally the service |

## Where state lives

| State | Where | Survives a crash? | Backed up? |
|---|---|---|---|
| The database (items, follows, tokens, sessions, settings incl. API keys, events) | legenda.db in the data directory (`--dir`, else LEGENDA_DIR, else ~/.legenda; `src/config.ts`) | yes: WAL, busy timeout 5 s | daily VACUUM INTO backups/, integrity-checked, newest 14 kept (`src/db/backup.ts`); plus a `legenda-label-pre-migration-v<n>-<timestamp>.db` copy taken before an existing database is migrated, never pruned (I22). A daily backup that fails only logs, so one that has stopped for 36 hours is said aloud: `backupStatus` in `src/db/backup.ts` (I24) |
| The CLI's server URL and token | client.json in the data directory the CLI runs with | n/a (written once by `legenda login`) | no |
| Server log (service only) | logs/serve.log in the data directory; the plist in ~/Library/LaunchAgents (`src/local/service.ts`) | n/a | no |

Instances share nothing: each is its own data directory and port. Migrations are an append-only
numbered list in `src/db/database.ts`, applied in order in one transaction each and recorded in
PRAGMA user_version. A failing migration rolls back its own transaction; there are no down
migrations, so undoing a bad one means restoring the pre-migration backup taken just before it
(I22). A database at a higher version than the code knows is refused at open, unchanged (I23).

## Trust boundaries

Auth is attribution, not a security boundary (`src/db/auth.ts`): a token names an actor, the
server enforces what that actor may do, and every write records it.

| Actor | Gets in by | Can | Can't |
|---|---|---|---|
| You | `you` token (CLI) or a session cookie got by trading a `you` token in the browser; a session ends 30 days after it was made (`SESSION_LIFETIME_DAYS` in `src/db/auth.ts`, cookie Max-Age the same) and when `you` is revoked | everything except the agent-only routes | start runs, suggest, add found docs, move cursors (agent-only); issue tokens over HTTP (no endpoint) |
| Agent (curator) | `agent:<name>` token in its own client.json, set by its otto launcher | read all but settings; start/finish runs, suggest, add found docs, decide intake, move agent-fed cursors, edit the profile with a note under a size cap; all capped and idempotent. Also, uncapped: force a poll of every app-polled follow, due or not (`src/server/routes/poll.ts`); fill empty fields of any item, such as links you pasted (enrich, `src/server/routes/curator.ts`) | add by hand, done, dismiss, restore, feedback, follow/unfollow/block, interests, read or change settings, sign in to the web app, issue tokens |
| Anyone with shell access as you | `legenda token <actor>` opens the database directly | issue any token; `legenda token list` (actor and created, never a token); `legenda token revoke <actor>` (user-only: refused with exit 3 when the CLI's configured token is an agent's; revoking `you` also deletes every session) | (outside the model: same user) |
| The network | binds 127.0.0.1 unless the listen_host setting says otherwise; Host must be a loopback name with our port or in allowed_hosts; writes with a foreign Origin get 403 | reach the API only with a token or cookie | DNS-rebind or reach it from another device unless allowed |

Secrets on disk: tokens and API keys in the database, a token in client.json. The data directory
and backups/ are 0700, the database, -wal, -shm, backups and client.json 0600; `legenda serve`
tightens looser ones on start (`src/db/fileModes.ts`, self-contained to copy). API keys are never
returned by any endpoint (I14). The logs/ directory is not in the set `legenda serve` tightens.

## Invariants

| # | Invariant | Enforced by |
|---|---|---|
| I1 | An agent token is refused every user-only command with exit 2, and nothing changes | `tests/e2e/m2-list-by-hand.test.ts`: "every user-only command is refused with exit 2, and changes nothing" |
| I2 | An agent token can't read or change settings | `tests/e2e/m5-curator-api.test.ts`: "an agent cannot read or change settings" |
| I3 | Only a `you` token can sign in to the web app | `tests/e2e/m3-web.test.ts`: "a browser signs in with a you token and gets a session cookie" |
| I4 | Only agents suggest or add what they found | `tests/e2e/m5-curator-api.test.ts`: "only agents suggest"; `tests/e2e/m8-docs.test.ts`: "only agents add what they found" |
| I5 | Tokens are issued only on the server machine, never over HTTP | **unenforced:** true by absence of an endpoint; no test asserts it |
| I6 | Adding a known item changes nothing; a dismissed item is never resurrected | `tests/e2e/m5-curator-api.test.ts`: "is idempotent: a known item returns existing and costs no cap"; `tests/e2e/m2-list-by-hand.test.ts`: "a dismissed item is never resurrected by adding it again" |
| I7 | The server enforces the curator's caps (daily, per source, per creator per run) | `tests/e2e/m5-curator-api.test.ts`: "the daily cap, overall and per source", "at most N per creator per run" |
| I8 | Every change made through a write route in the API's route table is an event recording the caller as its actor, except the two routes named under "Unverified" | `tests/e2e/r27-every-write-is-an-event.test.ts`: "every write route records an event with the caller as its actor" (walks `allRoutes()`; a new write route with no call and no named exception fails it); also `tests/e2e/m2-list-by-hand.test.ts`: "every change is an event, attributed" |
| I9 | With --json, success and failure are one JSON envelope on stdout; exit codes 0–4 | `tests/e2e/m1-add-list.test.ts`: describe "the envelope and exit codes" (exit 3 in "show finds an item by id prefix or URL") |
| I10 | Every example in `legenda agents` runs as documented | `tests/e2e/contract.test.ts`: "every example in a contract with all three sources runs as documented" |
| I11 | A foreign Host, or a write with a foreign Origin, gets 403 before any route but "/" (the page bundle, no data) | `tests/e2e/r2-host-origin.test.ts`: "a request for a foreign host is refused with 403, naming the host and allowed_hosts", "a POST with a foreign Origin is refused with 403" |
| I12 | With no listen_host set, the server binds 127.0.0.1 only | `tests/e2e/r2-file-modes.test.ts`: "with no listen_host set, legenda serve listens on 127.0.0.1 only" |
| I13 | Data files are private, and serve tightens looser ones | `tests/e2e/r2-file-modes.test.ts`: "a new data directory, database, -wal and -shm are created private", "after legenda serve starts on a data dir with 0644 files, the dirs are 0700 and the files 0600" |
| I14 | API keys are stored but never echoed | `tests/e2e/m5-curator-api.test.ts`: "keys are stored but never echoed" |
| I15 | Every legenda command the skill uses exists | `tests/unit/skill.test.ts`: "every legenda command it uses exists" |
| I16 | One backup a day, pruned to the newest | `tests/unit/service.test.ts`: "daily backups: one a day, pruned to the newest" |
| I17 | Tests never reach the network | **unenforced:** `tests/helpers/fakeWeb.ts` fails on unknown URLs, but only for code that uses the injected Fetcher; nothing catches a direct `fetch`. The m4 test "no test reaches the network" checks only what FakeWeb itself recorded, so it can't fail |
| I18 | Tests never touch the real data directory | **unenforced:** the preload `tests/setup.ts` points LEGENDA_DIR at a temp dir; no test asserts it |
| I19 | Migrations are append-only; a shipped one is never edited | **unenforced:** a comment in `src/db/database.ts`; candidate for a schema guard test |
| I20 | `src/core/` is pure (no fs, db, randomness, React), except that `nowIso` in `src/core/time.ts` reads the clock | **unenforced:** a convention in `PLAN.md` and `README.md`; candidate for an import check |
| I21 | No AI in the app | **unenforced:** no model SDK in `package.json` today; nothing stops one being added |
| I22 | An existing file-backed database is backed up as `pre-migration-v<n>` before it is migrated, and the daily prune never removes that backup | `tests/e2e/r16-pre-migration-backup.test.ts`: "an older file-backed database is backed up once, at its old version, before it is migrated", "a brand-new database and :memory: are not backed up", "a daily prune past the keep count leaves the pre-migration backup in place" |
| I23 | A database newer than the code is refused (exit 4) with the file and its -wal byte-for-byte unchanged; one exactly at the code's version opens | `tests/e2e/r16-newer-database-refused.test.ts`: "a database one version newer than this build is refused, byte-for-byte unchanged, naming both versions and the backup folder", "a newer database with un-checkpointed -wal frames is refused, the main file and the -wal both byte-for-byte unchanged", "the CLI and legenda serve refuse a newer database with exit 4, and the envelope with --json", "a database exactly at this build's version opens as before" |
| I24 | A daily backup more than 36 hours old (`BACKUP_STALE_MS`) is reported by `whoami` (`backup: {last, stale}`, behind the session check like the rest of `/api/*`), by the banner on every page, and by `legenda service status` (a warning line and exit 1); labelled and pre-migration backups don't count as the daily one | `tests/e2e/r30-stale-backup.test.ts`: "whoami says the daily backup is stale past 36 hours, with its time, and not at 35", "a fresh pre-migration or labelled backup beside an old daily one is still stale", "with no daily backup at all, stale only once the server has been up that long", "backupStatus is exact at the edge: 36 hours is not stale, a second more is", "a server with no data folder says nothing about backups"; `tests/unit/service.test.ts`: "service status warns and exits 1 when the daily backup is stale, running or not", "service status exits 0 without a warning when the daily backup is fresh", "service status with no daily backup warns only when the database is itself more than 36 hours old"; `tests/browser/pages.pw.ts`: "a stale backup is said on every page, and only while it is stale" |
| I25 | A revoked token stops working at once: its next API call gets 401; an agent can't revoke (exit 3); revoking `you` ends every browser session | `tests/e2e/r47-token-revoke.test.ts`: "a revoked agent token gets 401 on its next API call", "revoking you ends a browser session minted from a you token" |
| I26 | Sessions expire 30 days after they were made, however much they are used; the cookie's Max-Age matches | `tests/e2e/r47-token-revoke.test.ts`: "a session older than 30 days gets 401" |
| I27 | An open event stream re-checks its caller every `RECHECK_MS` (30 s, `src/server/server.ts`) and closes when the caller no longer authenticates | `tests/e2e/r47-token-revoke.test.ts`: "an open event stream closes when its caller is revoked" |

## Decisions

The design record is `PLAN.md` (principles, data model, contract, milestones); it isn't repeated here.

- 2026-09-27 · Bun + sqlite, JSON CLI over HTTP, actors with tokens, no AI in the app · taken from omnifactum's conventions; legenda is now the template the others copy · `PLAN.md` §1–2, 8f830e2
- 2026-09-27 · The agent reads private docs with its own tools; the app holds no credentials · keeps work secrets out of the app · `PLAN.md` §1, §9
- 2026-10-03 · Retry YouTube feeds, prefer the Data API when a key is set · the public feed flakes · bb763a3, 96e06e1
- 2026-10-21 · A check script wakes the curator only when the queue is low · skip needless runs · 10b4106
- 2026-10-24 · Bind 127.0.0.1 by default, Host/Origin check, private data files (R2) · LAN and DNS-rebinding exposure; copied from otto's check_request · 6127959, 49a8431
- 2026-10-24 · The curator gets its own client directory via an otto launcher · a shared client.json made your commands run as the curator · 21c2a98
- 2026-11-13 · Back up before migrating; refuse a database newer than the code (R16) · a landed change migrates real data on restart, and an older build must not run against a schema it doesn't know; the version is read through a read-only connection so a refusal writes nothing · copied from lectio's pre-migration backup (1d26351)
- 2026-11-26 · A stopped daily backup is said by `whoami`, a banner and `service status` (R30) · a failed backup only logged, and the folder still looked full; it rides on the signed-in `whoami` call because legenda has no health route and a token-less one would answer strangers · one pure `backupStatus` and one constant, for lectio and omnifactum to copy
- 2026-12-13 · Revoke by actor, not by token value; tokens stay plain at rest for now (R47) · a leaked agent token needed a hand-run `sqlite3 DELETE`; per-actor revoke needs no token in hand and no migration. Hashing tokens at rest is deferred: it needs a migration and changes the `token` output contract · copied from omnifactum's `account revoke`; lectio copies this (R47-lectio)

## Family

legenda is the reference map: lectio and omnifactum follow this map's shape and record only how
they differ. The shared design (JSON CLI and exit codes 0–4, actor tokens, local server with the
Host/Origin check, one sqlite file with append-only migrations, a skill run by otto) is in
`~/workspace/architect/FAMILY.md`.

## How to verify a change

Rung 3 on the verifiability ladder (`~/workspace/architect/VISION.md`): a change's UI can be
verified from screenshots that one command produces. Unit and e2e tests run with one command, and
the architect-build red/green workflow (new tests run against the base commit in a throwaway
worktree) works here. `tests/helpers/instance.ts` starts a real server on a free port against a
temp database with seeded fixtures and drives the real CLI; `bun run test:browser` (Playwright,
`tests/browser/`) starts the same instance for each test, seeds it (`seeds.ts`), and drives the web
app in desktop Chromium. `pages.pw.ts` has one test per page (list, add, following, taste, curator,
history): seeded content on the page, an axe check, no console errors or failed requests, and a
screenshot in `.playwright/gallery`. `flows.pw.ts` has one flow that acts: a video added by hand
on the Add page, marked watched with a reaction, and found in history with it. The browser run is
part of `bun run test`; `bun run test:fast` leaves it out.

`scripts/evidence.sh <out>` is the evidence command: it runs the browser suite and copies one
screenshot per page into `<out>` (`list.png`, `add.png`, `following.png`, `taste.png`,
`curator.png`, `history.png`, and `stale-backup.png`: the list under the stale-backup banner), and exits non-zero if the suite fails or a page has no screenshot.
The page list is at the top of the script. A change that touches the UI attaches that gallery as
its evidence.

Two axe rules are off, each for a real fault in the UI as it is, named where it is disabled in
`pages.pw.ts`: `link-name` on the list (a video card's thumbnail link has no name,
`src/web/ItemCard.tsx`) and `color-contrast` on taste, curator and history (the green pill,
`src/web/styles.css`).

```bash
bun install --frozen-lockfile
bun run test            # typecheck + the whole suite (187 tests) + the browser run (8 tests), about 25s
bun run test:fast       # the same without the browser run
bun run test:browser    # every page and one flow in a browser: screenshots, axe, console errors
scripts/evidence.sh /tmp/legenda-evidence   # the same run, and one screenshot per page in that folder
```

## Unverified

- The user's running instances: actual listen_host, allowed_hosts, ports, which sources are on,
  and whether the curator's launcher is set up as the README describes.
- The curator skill's behaviour in a real otto run (only its command names and text are tested).
- The launchd service on a real machine (`tests/unit/service.test.ts` checks the plist and
  install calls, not launchd itself).
- That a failed migration leaves the database usable: no migration beyond the first exists yet.
- The pre-migration backup on a real upgrade: with one shipped migration, I22's tests stand in
  for a later build through `openDatabase`'s `migrations` option. Restoring one is by hand.
- The web app beyond what the browser tests reach: each page is tested seeded, on desktop Chromium
  only, and one flow acts (add by hand, watched with a reaction). Untested in a browser: the
  sign-in form, following and unfollowing, editing interests and the profile, dismissing and
  blocking, feedback, the list's filters, a phone-sized screen, and the page updating from the
  event stream. The Taste page's profile is seeded empty.
- I8's exceptions, named in `tests/e2e/r27-every-write-is-an-event.test.ts`: `POST /api/poll` records its
  events as the poller's actor "app", so who forced a poll (you or the agent) is not recorded; and
  `POST /api/sources/:source/details` is a lookup that records no event (with a YouTube API key it
  counts quota units in the database without one: read from `src/sources/youtube.ts`, not run).
  Sign-in and sign-out (`/api/session` in `src/server/server.ts`) are outside the route table, write
  a session row, and record no event; no test covers them for I8.
- The two accessibility faults above (`link-name`, `color-contrast`) are known and not fixed.
