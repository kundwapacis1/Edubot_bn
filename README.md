# backend/

The EduBot API: a NestJS modular monolith over PostgreSQL + Prisma, REST under `/api/v1`, OpenAPI at `/api/docs`.
It stores accounts, organizations, classes, projects, versions, progress and AI data, and synchronizes them with the
offline-first frontend. It never runs a simulation and is never part of a robot's control loop (ADR-004, ADR-006).

Architecture: [docs/architecture](../docs/architecture/README.md) — start with `backend-module-map.md`, `api-security.md`,
`sync-contract.md` and `conflict-strategy.md`. Phase 2 status: [phase-2-completion-audit.md](../docs/architecture/phase-2-completion-audit.md).

## Modules (`src/`)

| Module | What it owns |
|---|---|
| `config` | typed environment, validated at start-up; no secret has a default |
| `prisma`, `health` | database connection; `GET /health` (database up/down) |
| `auth` | register, sign-in (email/username + password; class code + learner + PIN), refresh rotation, logout |
| `users` | `GET/PATCH /users/me` (profile fields only — never the role) |
| `organizations`, `classes` | memberships, classes, enrollment, teacher-created learners, credential reset |
| `projects` | the one project model (web, AI, robotics, IoT, combined), content validation, versions, restore, duplicate, sharing |
| `sync` | `POST /sync/push`, `GET /sync/pull`, the change feed, idempotency by `(user, opId)` |
| `assignments`, `progress`, `challenges`, `ai` | hand-ins and review, lesson results/activity days/badges, challenge progress, datasets/experiments |
| `common` | access token guard, 404-for-inaccessible access checks, rate limits, error shape, ids, cursors |
| `audit` | security-relevant events (sign-in failures, resets, visibility changes) — never content |

## Local development

Requirements: Node 20+, and the PostgreSQL 17 binaries (`initdb`, `pg_ctl`, `psql`) on this machine (or set `PG_BIN`).

```bash
npm install
cp .env.example .env                 # then set JWT_ACCESS_SECRET (see the comment in the file)
cp .env.test.example .env.test       # then set a test-only JWT_ACCESS_SECRET
npm run db:start                     # private cluster in backend/.pgdata, localhost:5433, databases edubot + edubot_test
npm run prisma:deploy                # apply the migrations to `edubot`
npm run start:dev                    # http://localhost:3000/api/v1 — docs at http://localhost:3000/api/docs
```

`npm run db:stop` stops the cluster; `npm run db:status` reports it. The cluster uses trust authentication and listens on
localhost only: it is for this machine, never for anything reachable from another one.

### Environment variables

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `PORT` | 3000 | |
| `DATABASE_URL` | — (required) | a PostgreSQL URL |
| `JWT_ACCESS_SECRET` | — (required) | ≥ 32 characters; production refuses the example value |
| `ACCESS_TOKEN_TTL_SECONDS` | 900 | access tokens are short-lived and held in memory by the client |
| `REFRESH_TOKEN_TTL_DAYS` | 30 | refresh tokens rotate on every use and live in an HttpOnly cookie |
| `CORS_ORIGINS` | none | comma-separated origins allowed with credentials (the frontend) |
| `RATE_LIMIT_SCALE` | 1 | multiplies every rate limit; tests raise it; production refuses anything but 1 |
| `RETENTION_INTERVAL_MINUTES` | 60 (0 in `test`) | how often the in-process retention job runs; `0` turns the timer off |
| `SYNC_RETENTION_DAYS` | 30 | sync feed rows and push answers are kept at least this long; values below 30 are refused |
| `IDEMPOTENCY_RETENTION_HOURS` | 24 | REST `Idempotency-Key` answers are kept at least this long; values below 24 are refused |

Never commit `.env` or `.env.test` (both are git-ignored). Secrets are never logged.

### Database and migrations

* Schema: `prisma/schema.prisma` — the approved Phase 1 draft plus two additive fields (see
  `docs/architecture/database/README.md`, "Phase 2 deviations"). Migrations: `prisma/migrations`.
* Change the schema → `npm run prisma:migrate` (creates a migration against the **dev** database) → commit the migration.
* Apply existing migrations anywhere else → `npm run prisma:deploy` (never `migrate dev` outside a disposable database).
* `npm run prisma:validate` checks the schema; `npm run prisma:generate` regenerates the client.

### Tests

```bash
npm run db:start
npm test            # Jest + supertest against the real app and the `edubot_test` database
```

The global setup refuses any database whose name does not end in `_test`, applies the real migrations, and every test
starts from empty tables. Suites: `auth` (passwords, sessions, refresh rotation and reuse, classroom sign-in and its
limits), `classes` (organizations, enrollment, roster), `projects` (ownership, 404 isolation, content validation,
versions, restore, duplicate, delete, concurrent saves), `sync` (push idempotency, conflicts including simultaneous
devices, pull snapshot/feed/cursors, learning data across devices), `learning` (assignments, progress, challenges, AI data),
`retention` (stale cursors including a fully pruned feed, retention boundaries, repeated runs, failures, user work kept).

The frontend has two further suites that run against a **running local** API (never a production one; they create
throwaway accounts): `src/tests/two-device-live.test.ts` (`EDUBOT_LIVE_API_URL=http://localhost:3000/api/v1 npm test`)
and the online-mode browser check `npm run e2e:api` (see `frontend/e2e/api-run.mjs`; the API must allow the
`http://localhost:5202` origin in `CORS_ORIGINS`). When running them repeatedly, start the API with `RATE_LIMIT_SCALE=10`
so the 5-registrations-per-hour limit does not stop the next run.

## Authentication

* **Access token**: JWT (HS256, `sub` + `sid` only, ~15 min). Every request reloads the session and user, so logout,
  resets and deleted accounts take effect immediately. Roles and memberships are never in the token.
* **Refresh token**: random, stored as a SHA-256 hash, sent only as an `HttpOnly; SameSite=Lax` cookie on `/api/v1/auth`.
  Each refresh revokes the old token and issues a new one; presenting a revoked token revokes the whole family (theft).
* **Passwords and PINs**: Argon2id only. Five wrong attempts lock that credential for five minutes.
* **Sign-in methods**: `POST /auth/login` (`login` = email or username), `POST /auth/login/class`
  (`{ code, userId, pin }`), and `POST /auth/register` (username *or* email — young learners never need an email).

### Classroom sign-in

1. A teacher (or organization admin) creates learners: `POST /classes/{id}/students { learners: [{ displayName }] }`.
   Each gets a permanent id, a unique username (`kezam.1a2b`), a one-time 6-digit PIN, an organization membership and an
   enrollment. The response is the printable sheet; PINs are never shown again.
2. The teacher enables it: `PATCH /classes/{id} { classroomSignInEnabled: true }`.
3. On the device: `GET /auth/class-lookup/{code}` (display names only) → the learner picks their name → PIN.
4. Lost PIN: `POST /classes/{id}/students/{userId}/credential` issues a new one and ends the learner's sessions (audited).

Limits: 5 attempts per minute per learner and 30 per minute per class (a classroom shares one address, so these are not
per-IP), plus a generous per-address ceiling. Unknown and disabled class codes look the same (404). A class code only
scopes the name list; it never grants access to the class's data.

## Synchronization

`POST /sync/push` applies each operation on its own, authorized exactly like the REST call it stands for, and records
its result under `(user, opId)` — a repeat answers `duplicate` and changes nothing. `GET /sync/pull` returns a snapshot
on the first call and the change feed after a signed, user-bound cursor afterwards.

Project content conflicts: a push whose `baseRevision` is older than the server's (or that loses a race with another
device — the revision check is a conditional update inside the transaction) keeps the server copy current and stores
the device's content as a `conflict` version; the answer carries the server copy, which the client shows from then on.

### Retention (`src/retention/retention.service.ts`)

Three kinds of bookkeeping rows are deleted once they are older than their documented window; nothing a learner or
teacher made (projects, versions including conflict copies, progress, submissions, AI data) is ever touched, and a
device's queued or unconfirmed work lives on the device, not in these tables.

| Table | Kept for | Deleted |
|---|---|---|
| `SyncChange` (pull feed) | `SYNC_RETENTION_DAYS` (30) | the contiguous oldest range of rows older than the window; its last `seq` is recorded in `SyncFeedState.prunedThroughSeq` in the same transaction |
| `SyncOperation` (push answers by `(user, opId)`) | `SYNC_RETENTION_DAYS` (30) | `receivedAt` older than the window; a device resending such an old operation has it judged again (every operation is safe to repeat) |
| `IdempotencyKey` (REST `Idempotency-Key`) | `IDEMPOTENCY_RETENTION_HOURS` (24) | `createdAt` older than the window |

A pull cursor below `prunedThroughSeq` answers `410 cursor_expired` — also when every feed row has been pruned — so a
device that was away too long resynchronizes in full instead of silently missing changes.

**Schedule**: a timer inside the API process (v1 runs one process; no job platform or Redis), first run one minute after
start-up, then every `RETENTION_INTERVAL_MINUTES`. Each step deletes by a condition and the watermark only moves forward
(`GREATEST`), so repeated, overlapping or interrupted runs are harmless; a run already in progress is joined, not
started twice; a failing step is logged and the others still run (the next run catches up). Every run logs one JSON line
(`retention.completed` or `retention.failed`) with the counts, cutoffs and duration.

**By hand** (local checks, operators): `npm run retention -- --dry-run` counts what would be deleted; `npm run retention`
deletes. Both use `DATABASE_URL` from `.env` — point it at the database you mean. Tests run the job against
`edubot_test` only (`test/retention.spec.ts`).

### Troubleshooting

| Symptom | Cause / what to do |
|---|---|
| Client says "Sign in to send these changes" | the page has no server session for this learner (reload while offline, or another account signed in). Sign in again; the queue is per user and waits |
| `410 cursor_expired` | cursor older than the pruned feed range (`SyncFeedState.prunedThroughSeq`), tampered, or another user's: the client performs a full resync automatically |
| An operation stays `stuck` | the server refused it permanently (`lastError.code`), e.g. `content_invalid`, `not_found`. It is kept; the learner can retry or export |
| A device "lost" an edit | it did not: look for a `conflict` version on the project ("Changes from another device") |
| `429 rate_limited` on classroom sign-in | more than 5 tries per learner or 30 per class in a minute; wait a minute |
| CORS error in the browser | add the frontend origin to `CORS_ORIGINS` |
| `Refusing to run tests against a database that is not a *_test database` | `.env.test` points at the wrong database |

## Known limitations (v1)

* Rate-limit counters are in process memory: correct for the single API process of v1; several processes need a shared store.
* Self-service password reset by email and email verification are not implemented (no email delivery service has been
  chosen); teachers reset learner credentials, and accounts need no email.
* Push idempotency is checked before the operation runs; two *simultaneous* requests carrying the same `opId` could both
  run (each operation is individually safe to repeat: content saves are idempotent, checkpoints are deduplicated by id).
* The retention timer runs in each API process; with several processes the steps stay safe (conditional deletes, the
  watermark only rises) but run once per process.
* Achievement rules the server cannot evaluate (they read page content) are accepted as audited claims; challenge
  completions are client-judged and capped by the catalog. This is bounded trust, not anti-cheat.
#   E d u b o t _ b n  
 #   E d u b o t _ b n  
 