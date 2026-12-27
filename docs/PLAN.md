# Four-day build plan

Deadline: Sun 27 Dec 2026, 11:59 PM IST. The build finishes on 24 Dec, which leaves 25 to 27 Dec for
fixes found while the deployment is running.

| Day | Date | Scope | Brief items | Done when |
| --- | --- | --- | --- | --- |
| 1 | Mon 21 Dec | Project base, schema, auth and roles, order state machine, idempotent orders, signed payment webhook, eval hook, `/docs` | M1, M2, M6 | An order can be placed, paid, accepted and marked READY through the API, with tests |
| 2 | Tue 22 Dec | Rider location store, offline detection, queue, dispatch worker, offers and accept, race tests | M3, M4, G1 | 100 riders and 300 orders in 2 minutes with no double assignment |
| 3 | Wed 23 Dec | SSE tracking, ETA, AI support through Groq tool calls, delay classification, first deployment | M5, M7 | The live URL streams rider movement and answers "where is my order?" from real data |
| 4 | Thu 24 Dec | React frontend, simulator script, bonus features, final docs | G2, bonus | All roles usable in the browser; simulator passes against the live URL |

## Day 1 (done)

- [x] Fastify app, config, Postgres pool, SQL migrations
- [x] One error format for every failure
- [x] M1: register, login, JWT, role checks
- [x] M2: order state machine, cancellation rules, `Idempotency-Key`
- [x] M6: HMAC-verified webhook, idempotent by event id, payment required before ACCEPTED
- [x] `POST /api/eval/actors` behind an env flag
- [x] OpenAPI at `/docs`, tests, CI, README, ARCHITECTURE

## Day 2 (done)

- [x] `POST /api/riders/:id/location` with `{"lat", "lng"}`: one unlogged row per rider, with a GiST index (`cube`, `earthdistance`)
- [x] Riders silent for 60 seconds are treated as offline
- [x] Postgres job queue claimed with `FOR UPDATE SKIP LOCKED`; the job is written in the same transaction as READY
- [x] Dispatch worker: nearest available rider in radius, 30 second offer, then the next rider; also `npm run worker`
- [x] `GET /api/riders/:id/offers`, accept, and decline
- [x] Database constraints against double assignment and over-capacity, race tests, and a 100-rider, 300-order load test

## Day 3 (done, except the first deployment)

- [x] `GET /api/orders/:id/track` over SSE, fed by Postgres `LISTEN/NOTIFY`, which also wakes the dispatch worker
- [x] ETA recalculated from the rider's latest position, checked every second while someone is following
- [x] `POST /api/support/ask` using Groq tool calls that read real order data, a check on every answer, and a
      non-AI fallback
- [x] Delay reason classification for ops: `GET /api/ops/delays`
- [x] Dockerfile for the API, tested by installing and running it as the image would
- [x] Deploy script for Google Cloud in asia-south1 (Mumbai): Cloud Run for the API, worker and SSE, with CPU
      always on and one warm instance; Cloud SQL for PostgreSQL; secrets in Secret Manager
- First deployment: moved from Google Cloud to AWS on 27 Dec (see below)

## Day 4 (done, except the runs that need the live URL)

- [x] React app: customer ordering and live map, restaurant queue, rider offers, admin view; served by the API
- [x] Simulator: 200 orders and 100 moving riders (`npm run simulate`); passed locally, with 0 double assignments
- [x] Bonus: rate limiting, two-order batching, surge-aware assignment
- [x] One image for the API and the frontend; the deploy script builds it from the repository root
- [x] Final README, ARCHITECTURE and AI usage log
- [x] Run the simulator against the live URL: 60 of 60 delivered, 0 double assignments
- [x] Add the live URL and the demo password to the README

## After the build (25 to 27 Dec)

- [x] Deployment moved to AWS on 27 Dec: one EC2 server with Docker Compose and Caddy (`deploy/aws/setup.sh`),
      tested with stand-in commands and with the browser test through Caddy
- [x] Run `deploy/aws/setup.sh` on the EC2 server: live at https://tomato-live-anand.duckdns.org
- [x] A real Groq answer on the live site, checked against the order data
- [x] Browser test of every role against the live site, then submitted on 27 Dec
