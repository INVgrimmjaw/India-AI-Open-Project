# Tomato Live

Order dispatch and live tracking backend for a food delivery service, built with Node.js and PostgreSQL.

This is a four-day build. **Days 1 to 3 are complete**: accounts and roles, the order lifecycle, payments,
rider locations, dispatch, live tracking with an ETA, and AI support. The Google Cloud deployment is scripted and
waiting for its first run. The React frontend and the simulator are planned for day 4. See
[docs/PLAN.md](docs/PLAN.md) for the schedule and [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

## Feature status

| Item | Feature | Status |
| --- | --- | --- |
| M1 | JWT auth, four roles, validation, one error format | Done |
| M2 | Order state machine, cancellation rules, idempotent creation | Done |
| M3 | Rider locations, offline after 60 seconds | Done |
| M4 | Dispatch worker, 30 second offers, safe under concurrency | Done |
| M5 | Live tracking over SSE: status, rider location, an ETA that updates | Done |
| M6 | Signed payment webhook, idempotent, payment before acceptance | Done |
| M7 | AI support through Groq tool calls, checked against the data; delay reasons for ops | Done |
| G1 | Integration tests for dispatch races | Done |
| G2 | Simulator: 200 orders, 100 riders | Planned, day 4 |
| Bonus | Batching, surge-aware assignment, rate limiting | Planned, day 4 |

## Setup

You need Node.js 24 or newer, and PostgreSQL 14 or newer with its standard `cube` and `earthdistance`
extensions, which ship with PostgreSQL. Docker is the easiest way to get PostgreSQL.

```bash
docker compose up -d --wait      # PostgreSQL on port 5433, with a dev and a test database

cd backend
npm install
cp .env.example .env             # fill in JWT_SECRET, PAYMENT_WEBHOOK_SECRET, SEED_PASSWORD; GROQ_API_KEY is optional
npm run seed                     # creates the tables and one demo login per role
npm run dev                      # http://localhost:4000, API docs at /docs
```

To use your own PostgreSQL instead, create two empty databases and set `DATABASE_URL` and
`TEST_DATABASE_URL` in `.env`.

| Command (in `backend/`) | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when a file changes |
| `npm start` | Start the API and the dispatch worker; pending migrations are applied first |
| `npm run worker` | Start only a dispatch worker, to add capacity alongside the API |
| `npm test` | Run all tests against `TEST_DATABASE_URL`, including a 100-rider, 300-order load test (about 40 s) |
| `npm run typecheck` | Check types. Node runs the TypeScript files directly, so there is no build step |
| `npm run seed` | Create the demo accounts |
| `npm run mock:pay -- <order_id> <amount>` | Act as the payment provider and send a signed webhook |

Every setting is described in [backend/.env.example](backend/.env.example).

## Test logins

`npm run seed` creates these accounts, and so does the server at startup when `SEED_PASSWORD` is set. They all
use that password. Accounts that already exist are left as they are.

| Role | Email |
| --- | --- |
| Admin | `admin@tomato.example` |
| Customer | `customer@tomato.example` |
| Restaurant | `restaurant@tomato.example` |
| Rider | `rider@tomato.example` |

The live URL and its demo password will be added here after the first deployment. The demo restaurant is in
central Bengaluru (12.9716, 77.5946), and the demo rider carries up to 2 orders.

## API

The full reference is at `/docs`, and as OpenAPI JSON at `/docs/json`.

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `POST /api/auth/register` | Anyone | Create a customer, restaurant or rider |
| `POST /api/auth/login` | Anyone | Get a token |
| `GET /api/auth/me` | Any role | The current account |
| `POST /api/orders` | Customer | Place an order. Needs an `Idempotency-Key` header |
| `GET /api/orders` | Any role | Your orders, newest first |
| `GET /api/orders/:id` | People in the order | The order and its history |
| `POST /api/orders/:id/status` | Depends on the move | Move the order to its next status |
| `POST /api/payments/webhook` | Payment provider | Signed payment events |
| `POST /api/riders/:id/location` | That rider | Report position, every 5 seconds |
| `GET /api/riders/:id` | That rider, admin | Position, online status, current orders |
| `GET /api/riders/:id/offers` | That rider, admin | Open offers: `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | Take the order, within 30 seconds |
| `POST /api/riders/:id/offers/:offerId/decline` | That rider | Pass the order to the next rider |
| `GET /api/orders/:id/track` | People in the order | Live status, rider position and ETA, as Server-Sent Events |
| `POST /api/support/ask` | Any role | Ask about an order in plain words: `{"question", "order_id"?}` |
| `GET /api/ops/delays` | Admin | Late and at-risk orders with the reasons, worst first |
| `POST /api/eval/actors` | Test runner | Create test actors. Only exists when `EVAL_HOOKS_ENABLED=true` |
| `GET /health` | Anyone | Is the API up and connected to its database? |

Send tokens as `Authorization: Bearer <token>`. Amounts are in rupees.

### Placing an order

```bash
curl -X POST http://localhost:4000/api/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: 6f1c2a" \
  -H "Content-Type: application/json" \
  -d '{
    "restaurant_id": "<uuid>",
    "items": [{ "name": "Masala Dosa", "quantity": 2, "price": 90 }],
    "drop": { "lat": 12.98, "lng": 77.6, "address": "12 MG Road" }
  }'
```

### Order status rules

| From | To | Who can do it |
| --- | --- | --- |
| PLACED | ACCEPTED | Restaurant, once the payment has succeeded |
| ACCEPTED | READY | Restaurant |
| READY | PICKED_UP | The rider who accepted the offer |
| PICKED_UP | DELIVERED | The assigned rider |
| PLACED | CANCELLED | Customer or restaurant |
| ACCEPTED | CANCELLED | Restaurant |
| READY | CANCELLED | Admin only |

An admin can make any of these moves. Anything else is a `409 INVALID_TRANSITION`. Cancelling a paid order sets
its `payment_status` to `REFUND_DUE`.

### Dispatch

When an order becomes READY, a job is queued in the same transaction. A worker offers the order to the nearest
online rider within 5 km of the restaurant who has a free slot. The rider has 30 seconds to accept. After that, or
on a decline, the order goes to the next nearest rider. A rider who has not pinged for 60 seconds is offline and
gets no offers. A late accept gets `409 OFFER_EXPIRED`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `DISPATCH_RADIUS_METRES` | 5000 | Only riders this close to the restaurant are offered the order |
| `OFFER_TIMEOUT_SECONDS` | 30 | Time a rider has to accept |
| `RIDER_OFFLINE_AFTER_SECONDS` | 60 | Silence after which a rider is offline |
| `DISPATCH_CONCURRENCY` | 8 | Worker loops in each process |
| `DISPATCH_WORKER_ENABLED` | true | Set to false to run the worker only in `npm run worker` processes |

[ARCHITECTURE.md](ARCHITECTURE.md) explains how double assignment and over-capacity are prevented, and what was
measured.

### Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream for the customer, the restaurant, the assigned rider
or an admin. It uses SSE rather than a WebSocket because the updates only go one way, and SSE reconnects by
itself. Send the token in the `Authorization` header, never in the URL.

The first event is a snapshot. After that, an event is sent when the order changes (`status`) and when the rider
moves (`location`, checked every second). Every 15 seconds the stream also sends an `eta` event if the expected
arrival has moved by 30 seconds or more, or the rider has gone offline or come back. If not, it sends a
`: keep-alive` comment. Every event carries the whole state, so a client can replace what it shows each time. The `data:` line is one
line in the stream, wrapped here:

```text
id: 3
data: {"type":"location","order_id":"…","status":"PICKED_UP","payment_status":"PAID","total":180,
       "rider":{"id":"…","location":{"lat":12.975,"lng":77.598},"last_seen_at":"…","online":true},
       "pickup":{"lat":12.9716,"lng":77.5946},"drop":{"lat":12.98,"lng":77.6,"address":"12 MG Road"},
       "eta":{"stage":"TO_CUSTOMER","arrives_at":"…","seconds":412,"distance_m":1180},
       "promised_at":"…","late":false,"minutes_late":0,"sent_at":"…"}
```

Each status change arrives as its own event, in order, even when several land within a second. The stream ends
after DELIVERED or CANCELLED. A reconnect to a finished order with a `Last-Event-ID` header gets `204`, which
tells `EventSource` to stop.

```js
// Browsers' EventSource cannot send headers, so read the stream with fetch.
const res = await fetch(`/api/orders/${id}/track`, { headers: { Authorization: `Bearer ${token}` } });
const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += value;
  const events = buffer.split("\n\n");
  buffer = events.pop();
  for (const event of events) {
    const data = event.split("\n").find((line) => line.startsWith("data: "));
    if (data) show(JSON.parse(data.slice(6)));
  }
}
```

**ETA.** Distance is measured in a straight line and multiplied by 1.3 for roads, at 20 km/h. Waiting stages use
fixed times: 3 minutes for the restaurant to accept, 15 to prepare, 5 to find a rider and 2 to hand over. The
estimate is worked out again from the rider's latest position each time. The first estimate becomes the order's
`promised_at`, and an order is late when its expected arrival is after that time.

### AI support

`POST /api/support/ask` answers questions such as "where is my order?" and "why is it late?". Groq's model
answers by calling three tools that read the database. Each tool runs with the caller's own permissions:

| Tool | Returns |
| --- | --- |
| `list_my_orders` | The caller's five most recent orders, newest first |
| `get_order_status` | Status, payment, ETA, the rider's distance and when the rider last pinged, and the timeline |
| `get_delay_reasons` | Whether the order is late, by how many minutes, and why |

Before an answer is returned, it is checked against what the tools read. The order asked about must have been read
by a tool, and any order id in the answer must have come from a tool. A sentence such as "your order has been
delivered" or "it is running late" must match the data. If the check fails, Groq is not configured, or a call to Groq fails or takes
more than 10 seconds, the reply is built from fixed sentences filled in from the same tools. `answered_by` and
`fallback_reason` say which happened:

```json
{
  "answer": "Your order is on its way to you. It should reach you in about 7 minutes.",
  "order_id": "…",
  "answered_by": "groq",
  "model": "openai/gpt-oss-120b",
  "fallback_reason": null,
  "tool_calls": [{ "name": "get_order_status", "arguments": { "order_id": "…" } }],
  "facts": { "status": "PICKED_UP", "eta": { "…": "…" }, "is_late": false, "primary_reason": null, "…": "…" }
}
```

**Delay reasons.** Each stage is compared with its expected time, plus a minute of grace. The reasons are
`PAYMENT_PENDING`, `RESTAURANT_SLOW_TO_ACCEPT`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `OFFERS_NOT_ACCEPTED`,
`DISPATCH_SLOW`, `PICKUP_SLOW`, `RIDER_OFFLINE` and `DELIVERY_SLOW`. The rules are fixed code, not AI, so the same
order always gets the same reasons. `GET /api/ops/delays` lists late and at-risk orders with these reasons and a
count for each reason.

### Errors

Every error has the same shape, and `request_id` matches the server log:

```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "An order cannot go from PLACED to DELIVERED.",
    "details": { "from": "PLACED", "to": "DELIVERED", "allowed": ["ACCEPTED", "CANCELLED"] }
  },
  "request_id": "0b9f6c1e-3f0e-4a53-9d43-1f1f0f7f0c11"
}
```

## Deployment

The API runs on Google Cloud Run in Mumbai (`asia-south1`), with PostgreSQL on Cloud SQL and the secrets in Secret
Manager. One instance stays warm with its CPU always on, because the dispatch worker and the tracking streams
work between requests. [deploy/gcp.sh](deploy/gcp.sh) does everything. Install the
[gcloud CLI](https://cloud.google.com/sdk/docs/install), then run, from the repository root:

```bash
gcloud auth login
export PROJECT_ID=your-project-id
PAYMENT_WEBHOOK_SECRET=... SEED_PASSWORD=... GROQ_API_KEY=... deploy/gcp.sh setup   # once, about 15 minutes
deploy/gcp.sh deploy                                                                # each release
```

`setup` turns on the APIs and creates the database, a service account and the secrets. It generates the database
password and the JWT secret itself. It can be run again: it skips what exists and stores new versions of the
secrets you pass. `deploy` builds [backend/Dockerfile](backend/Dockerfile) with Cloud Build, deploys it, and checks
`/health`. Migrations run when the server starts.

The pool sizes are set so that one instance uses 16 database connections, and the database allows 50. After the
evaluation closes on 31 Jan, delete the project, or the service and the database, to stop the charges.

## AI usage log

| Day | Tool | Used for |
| --- | --- | --- |
| 1 | Claude Code (Claude Opus 5.5) | Wrote the four-day plan, the backend code, the tests and these documents, working from the brief and the chosen stack (Node.js, PostgreSQL, React, Groq) |
| 2 | Claude Code (Claude Opus 5.5) | Wrote the rider location store, the dispatch worker and offers, the race and load tests, and updated these documents |
| 3 | Claude Code (Claude Opus 5.5) | Wrote live tracking, the ETA model, the delay rules, the Groq support module and its answer check, the tests, the Dockerfile and the Google Cloud deploy script, and updated these documents. Checked Groq's current models and Cloud Run's build permissions against their documentation |
