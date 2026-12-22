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

## Day 3

- [ ] `GET /api/orders/:id/track` over SSE, fed by Postgres `LISTEN/NOTIFY`, which can also wake the dispatch worker
- [ ] ETA recalculated on each location ping
- [ ] `POST /api/support/ask` using Groq tool calls that read real order data, with a non-AI fallback
- [ ] Delay reason classification for ops
- [ ] Deploy the API and database, and check that both stay up until 31 Jan

## Day 4

- [ ] React app: customer ordering and live map, restaurant queue, rider offers, admin view
- [ ] Simulator: 200 orders and 100 moving riders
- [ ] Bonus: rate limiting, two-order batching, surge-aware assignment
- [ ] Final README, ARCHITECTURE and AI usage log
