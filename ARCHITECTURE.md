# Architecture

Tomato Live is one Node.js process with separate modules, backed by one PostgreSQL database. Parts marked
**planned** are designed but not built yet.

## Components

```mermaid
flowchart LR
  client[Customer, restaurant,<br/>rider, admin]
  provider[Payment provider]
  subgraph api[Node.js process]
    auth[Auth]
    orders[Orders]
    payments[Payments]
    locations[Rider locations<br/>planned, day 2]
    dispatch[Dispatch worker<br/>planned, day 2]
    tracking[SSE tracking<br/>planned, day 3]
    support[AI support<br/>planned, day 3]
  end
  db[(PostgreSQL)]
  groq[Groq API<br/>planned, day 3]

  client -->|register, login| auth
  client -->|place, change status| orders
  provider -->|signed webhook| payments
  payments -->|marks paid| orders
  auth --> db
  orders --> db
  payments --> db
  client -.->|ping every 5 s| locations
  locations -.-> db
  db -.->|READY job| dispatch
  dispatch -.->|offers| db
  db -.->|NOTIFY| tracking
  tracking -.->|status, location, ETA| client
  support -.->|tool calls| groq
  support -.->|reads orders| db

  classDef planned stroke-dasharray: 5 5
  class locations,dispatch,tracking,support,groq planned
```

| Path in `backend/src` | Responsibility |
| --- | --- |
| `server.ts` | Starts the process: settings, migrations, listening, clean shutdown |
| `app.ts` | Wires plugins and modules together. Tests use it without opening a port |
| `config.ts` | Reads and checks environment variables at startup |
| `db/` | Connection pool, transaction helper, migration runner |
| `http/` | Error format, token and role checks, shared schemas |
| `modules/auth` | Accounts, passwords (scrypt), tokens |
| `modules/orders` | State machine, idempotent creation, history |
| `modules/payments` | Webhook signature, applying payments once |
| `modules/eval` | Test hook, registered only when enabled |

In each module, `routes.ts` handles HTTP and `service.ts` handles rules and SQL. The state machine is a pure
function with no database access, so all 144 combinations of from, to and role are tested directly.

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : delivers
  orders ||--o{ order_events : "has history"
  orders ||--o{ payment_events : "paid by"

  users { uuid id PK
    text role
    text email UK
    text password_hash }
  restaurants { uuid id PK
    float lat
    float lng }
  riders { uuid id PK
    int capacity }
  orders { uuid id PK
    text status
    text payment_status
    jsonb items
    bigint total_paise
    text idempotency_key UK
    text request_hash }
  order_events { bigint id PK
    text type
    text from_status
    text to_status
    text actor_role }
  payment_events { text id PK
    bigint amount_paise
    text outcome }
```

- `restaurants` and `riders` share their id with `users`. The id in a token is therefore also the id in URLs
  such as `/api/riders/:id/location`, and ownership checks need no extra lookup.
- `order_events` is append-only. It is the order's timeline, and AI support will read it to explain delays.

## How the important guarantees work

**No duplicate orders.** `UNIQUE (customer_id, idempotency_key)` decides, not application code. When two retries
arrive together, `INSERT ... ON CONFLICT DO NOTHING` lets one through. The other waits for it to commit and then
returns that order. A hash of the request detects a key that is reused for a different order.

**No illegal status changes.** Each change locks the order row with `SELECT ... FOR UPDATE`, checks the rules, then
updates the order and adds to its history in the same transaction. If "accept" and "cancel" arrive together, the
second one sees the result of the first. `CHECK` constraints back this up: an unpaid order cannot get past PLACED,
even through a direct SQL update.

**No forged or replayed payments.** The HMAC is computed over the raw bytes, because parsing and re-serialising the
JSON could change them, and compared in constant time. Signatures more than 5 minutes from the server's clock are
refused. Within that window, the event id is the primary key of `payment_events`, so sending an event again changes
nothing. The amount must equal the order total.

**Money is exact.** Amounts are converted to whole paise on the way in and stored as integers.

## Trade-offs

| Choice | Why | Cost |
| --- | --- | --- |
| One process with modules | Easy to deploy and explain; the brief allows it | The API and the worker scale together until they are split |
| PostgreSQL for everything, including the planned queue and locations | A status change and its dispatch job can commit together, so no job is lost | Redis would handle more location writes per second |
| Plain SQL, no ORM | Locks and constraints are the core of this system and stay visible | Row types are written by hand |
| Node runs TypeScript directly | No build step, and stack traces match the source | Needs Node 24+; type checking is a separate command |
| Tokens are not stored on the server | No lookup on each request | A token cannot be revoked before it expires (12 hours) |
| Item names and prices come in the request | There is no menu service in scope | A real system must look prices up on the server |
| Repeated payment events return 200, not an error | Providers keep retrying until they get a 2xx | The `duplicate` field is the only sign of a repeat |
| Refunds are only marked `REFUND_DUE` | The mock provider has no refund API | Someone has to act on them |
| The eval hook gives out tokens without a login | The automated tests need it | It must stay off outside the evaluation deployment |

## Planned design for day 2

These are intentions, to be confirmed by the race tests.

- **Dispatch job.** READY writes a job row in the same transaction. Workers claim jobs with
  `FOR UPDATE SKIP LOCKED`, so parallel workers never take the same one.
- **No double assignment.** A partial unique index allows one live offer per order. Accepting locks the rider and
  the order, then checks the offer, its deadline and the rider's load before assigning.
- **Accepting after 30 seconds.** The deadline is checked with the database clock inside the accept transaction. A
  late accept gets a 409, even if the worker has not yet moved the order to the next rider.
- **Location writes.** One row per rider, overwritten in place. 100 riders pinging every 5 seconds is 20 writes per
  second. For many more riders, writes can be batched, or this one table can move to Redis GEO.
