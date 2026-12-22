# Architecture

Tomato Live is one Node.js deployable with separate modules, backed by one PostgreSQL database. The dispatch
worker runs inside the API process by default, and can also run as separate processes. Parts marked **planned**
are designed but not built yet.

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
    tracking[SSE tracking<br/>planned, day 3]
    support[AI support<br/>planned, day 3]
  end
  db[(PostgreSQL)]
  groq[Groq API<br/>planned, day 3]

  client -->|register, login| auth
  client -->|place, change status| orders
  provider -->|signed webhook| payments
  rider -->|ping every 5 s,<br/>accept, decline| riders
  auth --> db
  orders -->|READY writes a job| db
  payments --> db
  riders --> db
  worker -->|claims jobs with<br/>SKIP LOCKED| db
  db -.->|NOTIFY| tracking
  tracking -.->|status, location, ETA| client
  support -.->|tool calls| groq
  support -.->|reads orders| db

  classDef planned stroke-dasharray: 5 5
  class tracking,support,groq planned
```

| Path in `backend/src` | Responsibility |
| --- | --- |
| `server.ts` | Starts the API and, unless switched off, the dispatch worker. Applies migrations and shuts down cleanly |
| `worker.ts` | Runs only the dispatch worker, for adding dispatch capacity in separate processes |
| `app.ts` | Wires plugins and modules together. Tests use it without opening a port |
| `config.ts` | Reads and checks environment variables at startup |
| `db/` | Connection pools, transaction helper, migration runner |
| `http/` | Error format, token and role checks, shared schemas |
| `modules/auth` | Accounts, passwords (scrypt), tokens |
| `modules/orders` | State machine, idempotent creation, history |
| `modules/payments` | Webhook signature, applying payments once |
| `modules/riders` | Location pings, rider status, listing, accepting and declining offers |
| `modules/dispatch` | The queue, the worker, and the rules for rider slots |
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
  for a free rider. AI support will read it to explain delays.

## Dispatch

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant Rd as Rider
  R->>API: status READY
  API->>DB: order READY + dispatch job, one transaction
  loop every 250 ms per worker loop
    W->>DB: claim a due job (FOR UPDATE SKIP LOCKED)
  end
  W->>DB: lock order, take nearest free rider's slot, insert offer (30 s), job due at expiry
  Rd->>API: GET offers
  Rd->>API: accept
  API->>DB: lock order, offer still open by DB clock? assign rider
  Note over W,DB: no accept in 30 s: the job comes due,<br/>the worker expires the offer and asks the next rider
```

1. **Queue.** Marking an order READY writes a `dispatch_jobs` row in the same transaction, so a READY order always
   has a job, and dispatch never runs inside an HTTP request.
2. **Claiming.** Worker loops take due jobs with `FOR UPDATE SKIP LOCKED`, so each loop gets a different job and
   none waits for another. Loops and processes can be added freely.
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

## Measured

`test/dispatch-load.test.ts` runs the evaluation's scenario in-process on a laptop: 100 moving riders,
capacity 2, and 300 orders arriving about 60 a second, 24 times the evaluation's rate. All 300 are delivered in
10 to 25 seconds, each assigned exactly once. With 8 worker loops, a READY order waits a median of about 0.25 s
for its first offer, and p95 is under 0.6 s. With 2 loops the median was 3 s, because the queue backed up.

The race tests were checked by removing the order lock from accept: three of them failed, including the one where
eight workers and twenty double-tapping riders compete.

## Trade-offs

| Choice | Why | Cost |
| --- | --- | --- |
| One deployable with modules | Easy to deploy and explain; the brief allows it | The worker shares a process with the API unless run separately |
| PostgreSQL for the queue | The job commits with the status change, so none is lost; `SKIP LOCKED` spreads jobs | Workers poll every 250 ms when idle |
| `cube` and `earthdistance` instead of PostGIS | Ship with PostgreSQL, so they work on any host; GiST gives indexed radius and nearest queries | A sphere, not an ellipsoid: distances are within about 0.5% |
| `UNLOGGED` location table | Cheaper writes for data that is replaced every 5 seconds | Positions are lost if the database crashes, until the next ping |
| Load counter on `riders` | Full riders are filtered out by the index scan; a `CHECK` enforces capacity | Every path that frees a slot must lower it, so tests check it against the real count |
| Slot taken at offer time | A rider can never be offered more than they can carry | A slot is held for up to 30 seconds while an offer is open |
| Plain SQL, no ORM | Locks and constraints are the core of this system and stay visible | Row types are written by hand |
| Node runs TypeScript directly | No build step, and stack traces match the source | Needs Node 24+; type checking is a separate command |
| Tokens are not stored on the server | No lookup on each request | A token cannot be revoked before it expires (12 hours) |
| Item names and prices come in the request | There is no menu service in scope | A real system must look prices up on the server |
| The eval hook gives out tokens without a login | The automated tests need it | It must stay off outside the evaluation deployment |

## Planned for day 3

- **Tracking.** `GET /api/orders/:id/track` over SSE. Status changes and pings will send PostgreSQL `NOTIFY`, so
  every API instance can push updates to its own subscribers. The same signal can wake the dispatch worker instead
  of polling.
- **ETA.** Recomputed on each ping, from distance and recent speed.
- **AI support.** Groq tool calls that read the order and its history, so answers come from data.
