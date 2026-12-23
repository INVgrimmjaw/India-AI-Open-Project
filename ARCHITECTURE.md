# Architecture

Tomato Live is one Node.js deployable with separate modules, backed by one PostgreSQL database. The dispatch
worker runs inside the API process by default, and can also run as separate processes. PostgreSQL `LISTEN/NOTIFY`
carries order changes to the tracking streams and wakes the dispatch worker, so API instances need no other
shared service. The React frontend and the simulator are planned for day 4.

## Components

```mermaid
flowchart LR
  client[Customer, restaurant,<br/>admin]
  rider[Rider app]
  provider[Payment provider]
  subgraph api[API process]
    auth[Auth]
    orders[Orders]
    payments[Payments]
    riders[Rider locations<br/>and offers]
    worker[Dispatch worker<br/>8 loops]
    listener[Listener<br/>one connection]
    tracking[Tracking hub<br/>SSE streams]
    support[AI support]
  end
  db[(PostgreSQL)]
  groq[Groq API]

  client -->|register, login| auth
  client -->|place, change status| orders
  provider -->|signed webhook| payments
  rider -->|ping every 5 s,<br/>accept, decline| riders
  auth --> db
  orders -->|READY writes a job| db
  payments --> db
  riders --> db
  worker -->|claims jobs with<br/>SKIP LOCKED| db
  db -.->|NOTIFY on commit| listener
  listener -->|order changed| tracking
  listener -->|job due| worker
  tracking -->|reads order, polls<br/>followed riders| db
  tracking -.->|status, location, ETA| client
  client -->|ask| support
  support <-->|chat with tools| groq
  support -->|tools read orders| db
```

| Path in `backend/src` | Responsibility |
| --- | --- |
| `server.ts` | Starts the API and, unless switched off, the dispatch worker. Applies migrations and shuts down cleanly |
| `worker.ts` | Runs only the dispatch worker, for adding dispatch capacity in separate processes |
| `app.ts` | Wires plugins and modules together. Tests use it without opening a port |
| `config.ts` | Reads and checks environment variables at startup |
| `logger.ts` | JSON log lines for the worker process |
| `db/` | Connection pools, transaction helper, migration runner, and the `LISTEN` connection |
| `http/` | Error format, token and role checks, shared schemas |
| `modules/auth` | Accounts, passwords (scrypt), tokens, the demo logins |
| `modules/orders` | State machine, idempotent creation, history |
| `modules/payments` | Webhook signature, applying payments once |
| `modules/riders` | Location pings, rider status, listing, accepting and declining offers |
| `modules/dispatch` | The queue, the worker, and the rules for rider slots |
| `modules/tracking` | The facts query, the ETA model, the tracking hub and the SSE route |
| `modules/support` | Delay rules, the Groq client, the support tools, the answer check, the ops delay list |
| `modules/eval` | Test hook, registered only when enabled |

In each module, `routes.ts` handles HTTP and the other files handle rules and SQL. The order state machine is a
pure function with no database access, so all 144 combinations of from, to and role are tested directly.

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  riders ||--o| rider_locations : "is at"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : delivers
  orders ||--o{ order_events : "has history"
  orders ||--o{ payment_events : "paid by"
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o| dispatch_jobs : "waits in"

  users { uuid id PK
    text role
    text email UK
    text password_hash }
  restaurants { uuid id PK
    float lat
    float lng }
  riders { uuid id PK
    int capacity
    int load }
  rider_locations { uuid rider_id PK
    cube position
    timestamptz updated_at }
  orders { uuid id PK
    text status
    text payment_status
    uuid rider_id FK
    jsonb items
    bigint total_paise
    timestamptz promised_at
    text idempotency_key UK }
  offers { uuid id PK
    text status
    int distance_m
    timestamptz expires_at }
  dispatch_jobs { uuid order_id PK
    timestamptz run_at
    text last_outcome }
  order_events { bigint id PK
    text type
    text to_status
    jsonb details }
  payment_events { text id PK
    bigint amount_paise
    text outcome }
```

- `restaurants` and `riders` share their id with `users`, so the id in a token is also the id in URLs such as
  `/api/riders/:id/location`.
- `riders.load` counts the orders a rider carries plus the offers waiting for them. `CHECK (load BETWEEN 0 AND
  capacity)` makes going over capacity impossible.
- `rider_locations` is `UNLOGGED`, with one row per rider and a GiST index on `position`.
- `order_events` is the order's timeline: status changes, payments, offers sent, expired and declined, and waits
  for a free rider. The ETA, the delay rules and AI support all read it, and every insert sends a notification.
- `orders.promised_at` is the first ETA, saved when the order is placed. Lateness is measured against it.

## Dispatch

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant Rd as Rider
  R->>API: status READY
  API->>DB: order READY + dispatch job + NOTIFY, one transaction
  DB-->>W: on commit: wake one idle loop
  W->>DB: claim a due job (FOR UPDATE SKIP LOCKED)
  W->>DB: lock order, take nearest free rider's slot, insert offer (30 s), job due at expiry
  Rd->>API: GET offers
  Rd->>API: accept
  API->>DB: lock order, offer still open by DB clock? assign rider
  Note over W,DB: no accept in 30 s: the job comes due,<br/>the worker expires the offer and asks the next rider
```

1. **Queue.** Marking an order READY writes a `dispatch_jobs` row in the same transaction, so a READY order always
   has a job, and dispatch never runs inside an HTTP request.
2. **Claiming.** Worker loops take due jobs with `FOR UPDATE SKIP LOCKED`, so each loop gets a different job and
   none waits for another. Loops and processes can be added freely. Queueing a job, or making one due at once
   after a decline or a late accept, sends a `NOTIFY` that wakes one idle loop. Idle loops still check every
   250 ms, which covers jobs that come due on their own, like expired offers, and a lost listener connection.
3. **Choosing a rider.** One statement finds the nearest online rider within 5 km of the restaurant who has a free
   slot and was not offered this order in the last 2 minutes, then raises their `load`. The GiST index answers the
   radius filter and the nearest-first ordering together.
4. **Waiting.** The job's next run is set to the offer's deadline. If the rider declines, the job is due at once.
5. **No rider free.** The job is retried every 2 seconds. The history notes the wait once.

## How the guarantees work

**One rider per order.**

- At most one offer per order can be open, enforced by a partial unique index (`WHERE status = 'PENDING'`).
- Accepting locks the order row and reads the offer again after taking the lock. It then checks that the offer is
  still open and in time, and that the order is READY with no rider.
- The worker, accept, decline and status changes all lock the order row before changing anything about it, so
  for one order they happen one at a time.
- `orders.rider_id` holds one rider, and a second partial unique index allows one accepted offer per order.

**No rider over capacity.** A rider's slot is taken when the offer is made. The statement locks the rider row with
`SKIP LOCKED`, so a rider another worker is claiming is passed over, not waited for. PostgreSQL then checks
`load < capacity` again on the locked row. `CHECK (load <= capacity)` refuses anything the code gets wrong. Slots
come back when an offer expires, is declined or is withdrawn, and when the order is delivered or cancelled. Each
of these happens in the same transaction as the change that frees the slot.

**Accepting after the timeout.** The deadline is checked against the database clock inside the accept
transaction. A late accept gets `409 OFFER_EXPIRED`. The same transaction closes the offer, frees the rider's slot
and makes the job due, so the next rider gets the order without waiting for the worker's timer. If the worker
expired the offer first, the accept finds it closed and gets the same 409. That rider is not offered the same
order again for 2 minutes.

**Scaling location writes.** A ping is one upsert on the rider's single row: the table is as big as the fleet, not
the ping history. The table is `UNLOGGED`, so pings skip the write-ahead log, and they never touch `riders`, so
they do not wait for dispatch locks. 100 riders pinging every 5 seconds is 20 writes a second; a city fleet of
10,000 riders would be 2,000, which one PostgreSQL instance handles. Past that, pings can be batched into one
multi-row upsert per second. The location table can also move to Redis GEO without changing the API.

**Offline riders.** Nothing has to mark riders offline. Every query that needs online riders requires a ping in
the last 60 seconds.

**No duplicate orders.** `UNIQUE (customer_id, idempotency_key)` decides. When two retries arrive together, one
insert goes through. The other waits for it to commit, then returns that order. A hash of the request catches a
key reused for a different order.

**No illegal status changes.** Each change locks the order row, checks the rules, then updates the order, writes
history and queues or releases dispatch work in one transaction. `CHECK` constraints back this up: an unpaid order
cannot get past PLACED.

**No forged or replayed payments.** The HMAC covers the raw bytes and is compared in constant time. Signatures
more than 5 minutes from the server clock are refused. The event id is the primary key of `payment_events`, so a
repeated event changes nothing. The amount must equal the order total.

**Deadlocks.** The worker holds a job row, then takes the order lock. Code that already holds an order lock
changes job rows only through `SKIP LOCKED`, so it never waits for the worker. Rider rows are locked last
everywhere.

## Live tracking

```mermaid
sequenceDiagram
  participant C as Customer
  participant H as Tracking hub
  participant L as Listener
  participant DB as PostgreSQL
  C->>H: GET /api/orders/:id/track
  H->>DB: load order facts
  H-->>C: snapshot
  Note over DB: any API instance changes the order:<br/>history row + NOTIFY, one transaction
  DB-->>L: on commit: order id
  L->>H: order changed
  H->>DB: facts + history rows since the last event sent
  H-->>C: one status event per change, in order
  loop every second, while anyone follows a rider
    H->>DB: positions of all followed riders, one query
    H-->>C: location event when the rider moved
  end
```

- **One listener per process.** A single connection runs `LISTEN` for every channel and reconnects with backoff.
  Streams do not hold database connections. On reconnect, every followed order is read again, so nothing missed
  while it was down stays missing.
- **Status changes by notification.** The history insert sends `NOTIFY` with the order id in the same
  transaction. PostgreSQL delivers it only on commit, so a stream never shows a change that was rolled back. It
  works across API instances.
- **No change is skipped.** When several changes land while the hub is still reading, the hub replays the
  history rows since the last event it sent, so PAID, ACCEPTED and READY each arrive as their own event. History
  ids for one order follow commit order, because every change holds the order row lock.
- **Positions by polling.** A ping stays one upsert with no `NOTIFY`. Once a second, the hub reads the positions
  of the riders someone is following, in one query, and sends a `location` event when one has moved. 100 riders
  pinging every 5 seconds would be 20 notifications a second for nothing, since most riders have no follower.
- **Every event is the whole state.** A client never merges, and a slow client only gets the newest event,
  because the hub drops older ones it could not send yet.
- **Lifetime.** Streams close after DELIVERED or CANCELLED, when the server shuts down, and when the client
  leaves. Timers run only while there are streams.

## ETA

All figures are in `ETA_MODEL` in `modules/tracking/eta.ts`.

| Stage | Expected time left |
| --- | --- |
| `AWAITING_PAYMENT`, `AWAITING_RESTAURANT` | 3 min to accept + 15 min to prepare + 5 min to find a rider + restaurant to customer |
| `PREPARING` | What is left of the 15 minutes since the restaurant accepted + 5 min + restaurant to customer |
| `FINDING_RIDER` | 5 min + restaurant to customer |
| `TO_RESTAURANT` | Rider to restaurant + 2 min handover + restaurant to customer (5 min instead of the first leg until the rider's first ping) |
| `TO_CUSTOMER` | Rider to customer (until a ping arrives: the whole ride, counted from pickup) |

A trip is the straight-line (haversine) distance times 1.3 for roads, at 20 km/h. The estimate is worked out
again from the rider's latest position for each event. `promised_at` is the first estimate, so an order is late when its expected arrival passes the time
the customer was first told.

## Delay reasons

`classifyDelay` compares each stage of the timeline with its expected time, with one minute of grace, and gives
the reasons with the minutes each one cost: `PAYMENT_PENDING`, `RESTAURANT_SLOW_TO_ACCEPT`, `KITCHEN_DELAY`,
`NO_RIDER_AVAILABLE` (the history shows waits for a free rider), `OFFERS_NOT_ACCEPTED` (offers expired or were
declined), `DISPATCH_SLOW`, `PICKUP_SLOW`, `RIDER_OFFLINE` and `DELIVERY_SLOW`. The primary reason is the one
that cost the most. The rules are plain code over the same facts as the ETA, so ops and the support answers
always agree.

## AI support

```mermaid
sequenceDiagram
  participant C as Caller
  participant S as Support
  participant G as Groq
  participant DB as PostgreSQL
  C->>S: POST /api/support/ask
  S->>G: question + three tools
  G->>S: call get_order_status
  S->>DB: read the order, with the caller's access check
  S->>G: tool result
  G->>S: answer text
  S->>S: check the answer against what the tools read
  S-->>C: answer, or the rules answer if the check fails
```

- **Tools.** `list_my_orders`, `get_order_status` and `get_delay_reasons`. Each runs with the caller's
  permissions: another customer's order looks the same as one that does not exist.
- **Answer check.** The order asked about must have been read by a tool. Any order id in the answer must have
  come from a tool. Phrases that claim a status, such as "has been delivered" or "was picked up", must match the
  status read. Phrases about lateness must match the delay rules. Negations such as "has not been picked up" are
  allowed.
- **Fallback.** Without a key, on a Groq error or timeout, or when the check fails, the answer is built from
  fixed sentences filled in from the same tools. The response says which happened and why, and lists the tool
  calls.
- **Prompt injection.** The question is passed as data, and the tools can only read orders the caller may see,
  so a crafted question can at most change the wording. The check still applies.
- **Model.** `openai/gpt-oss-120b` at temperature 0, at most 4 tool rounds, 10 seconds for each call. It can be
  changed with `GROQ_MODEL`.

## Measured

`test/dispatch-load.test.ts` runs the evaluation's scenario in-process on a laptop: 100 moving riders,
capacity 2, and 300 orders arriving about 60 a second, 24 times the evaluation's rate. Each order is assigned
exactly once.

| Run | All 300 delivered | READY to first offer: median | p95 | max |
| --- | --- | --- | --- | --- |
| Day 3, worker woken by `NOTIFY`, test run alone | 9.0 s | 63 ms | 232 ms | 513 ms |
| Day 3, alongside the other test files on the same database | 22.9 s | 175 ms | 448 ms | 1092 ms |
| Day 2, polling only, alongside the other test files | 10 to 25 s | about 250 ms | under 600 ms | |

With 2 loops instead of 8, the median was 3 s, because the queue backed up.

Each guarantee was checked by breaking it on purpose and seeing a test fail:

| Removed | Tests that failed |
| --- | --- |
| The order lock in accept | 3 race tests, including eight workers against twenty double-tapping riders |
| `NOTIFY` from the history insert | 2 tracking tests |
| Waking the worker on `NOTIFY` | The test that a READY order is offered without waiting for a poll |
| History replay in the hub | The test that changes landing during a slow read each arrive as their own event |
| The answer check | 2 support tests, including an invented "delivered" |

## Trade-offs

| Choice | Why | Cost |
| --- | --- | --- |
| One deployable with modules | Easy to deploy and explain; the brief allows it | The worker shares a process with the API unless run separately |
| PostgreSQL for the queue | The job commits with the status change, so none is lost; `SKIP LOCKED` spreads jobs | Idle loops still poll every 250 ms, as a safety net |
| `LISTEN/NOTIFY` for changes | Delivered on commit and across instances, with no extra service | Commits that notify take a global lock, which limits a busy database; a city-scale system would move to Redis or Kafka |
| SSE, not WebSocket | Updates only go one way; it is plain HTTP and reconnects by itself | Browsers' `EventSource` cannot send an `Authorization` header, so web clients read it with `fetch` |
| Polling followed riders' positions | Pings stay a single cheap upsert | A rider's move reaches the stream up to a second later |
| A fixed ETA model | Easy to explain and test; no traffic data in scope | Ignores traffic and each rider's real speed |
| Delay reasons from rules, not AI | Same order, same reasons; ops can trust them | New kinds of delay need code |
| Checking AI answers against the data | A wrong status never reaches a customer | A correct but unusually worded answer may be replaced by the plainer rules answer |
| `cube` and `earthdistance` instead of PostGIS | Ship with PostgreSQL, so they work on any host; GiST gives indexed radius and nearest queries | A sphere, not an ellipsoid: distances are within about 0.5% |
| `UNLOGGED` location table | Cheaper writes for data that is replaced every 5 seconds | Positions are lost if the database crashes, until the next ping |
| Load counter on `riders` | Full riders are filtered out by the index scan; a `CHECK` enforces capacity | Every path that frees a slot must lower it, so tests check it against the real count |
| Slot taken at offer time | A rider can never be offered more than they can carry | A slot is held for up to 30 seconds while an offer is open |
| Plain SQL, no ORM | Locks and constraints are the core of this system and stay visible | Row types are written by hand |
| Node runs TypeScript directly | No build step, and stack traces match the source | Needs Node 24+; type checking is a separate command |
| Tokens are not stored on the server | No lookup on each request | A token cannot be revoked before it expires (12 hours) |
| Item names and prices come in the request | There is no menu service in scope | A real system must look prices up on the server |
| The eval hook gives out tokens without a login | The automated tests need it | It must stay off outside the evaluation deployment |
| One Cloud Run instance, CPU always on | The worker and the streams run between requests; one instance keeps it simple | No failover; a second instance works, because notifications cross instances |
| Cloud SQL `db-f1-micro` | The cheapest tier, enough for the evaluation's load | Shared CPU; the script notes how to move up a tier |

## Deployment

```mermaid
flowchart LR
  user[Browser or<br/>evaluator] -->|HTTPS| run[Cloud Run, asia-south1<br/>1 instance, CPU always on<br/>API + worker + streams]
  run -->|Unix socket| sql[(Cloud SQL<br/>PostgreSQL 17)]
  run -->|at startup| secrets[Secret Manager]
  run -->|HTTPS| groq[Groq API]
```

`deploy/gcp.sh setup` creates the database, the runtime service account (allowed only to reach Cloud SQL and read
secrets) and the secrets. `deploy/gcp.sh deploy` builds `backend/Dockerfile` with Cloud Build and deploys it.
Requests may last an hour, so streams stay open. The instance uses 8 API connections, 7 worker connections and 1
listener connection, 16 in all, and the database allows 50, so a rollout that briefly runs two instances fits.

## Planned for day 4

- **Frontend.** React screens for each role, with the live map fed by the tracking stream.
- **Simulator.** 200 orders and 100 moving riders against the live URL.
- **Bonus.** Rate limiting, two-order batching and surge-aware assignment.
