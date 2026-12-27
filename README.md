# Tomato Live

Order dispatch and live tracking for a food delivery service: a Node.js and PostgreSQL backend, a React app
for customers, restaurants, riders and ops, and a simulator.

All four days of the build are done: accounts and roles, the order lifecycle, payments, rider locations,
dispatch, live tracking with an ETA, AI support, the frontend, the simulator, and the three bonus features. It
runs live at **https://tomato-live-anand.duckdns.org**, on one AWS server (see [Deployment](#deployment)). See [docs/PLAN.md](docs/PLAN.md) for the schedule and
[ARCHITECTURE.md](ARCHITECTURE.md) for the design.

![The customer's live tracking page: the rider on the map, the ETA, the order's progress and support](docs/screenshots/customer-tracking.jpg)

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
| G2 | Simulator: 200 orders and 100 moving riders, over HTTP, with its own checks | Done |
| Bonus | Batching: a second order on the same ride, when the drops are close | Done |
| Bonus | Surge-aware assignment: wider batching where orders outnumber free riders | Done |
| Bonus | Rate limiting: login, registration, support questions, and a per-account flood guard | Done |
| Extra | React frontend for all four roles, with a live map | Done |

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

cd ../frontend                   # in a second terminal
npm install
npm run dev                      # http://localhost:5173, which passes /api calls on to port 4000
```

Or build the frontend once with `npm run build` in `frontend/`. The API then serves it at
http://localhost:4000, which is how the deployment runs.

To use your own PostgreSQL instead, create two empty databases and set `DATABASE_URL` and
`TEST_DATABASE_URL` in `.env`.

| Command (in `backend/`) | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when a file changes |
| `npm start` | Start the API and the dispatch worker; pending migrations are applied first |
| `npm run worker` | Start only a dispatch worker, to add capacity alongside the API |
| `npm test` | Run all tests against `TEST_DATABASE_URL`, including a 100-rider, 300-order load test (about a minute) |
| `npm run typecheck` | Check types. Node runs the TypeScript files directly, so there is no build step |
| `npm run seed` | Create the demo accounts |
| `npm run mock:pay -- <order_id> <amount>` | Act as the payment provider and send a signed webhook |
| `npm run simulate -- --url <base URL>` | Run the G2 simulator: 200 orders and 100 moving riders, see below |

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

**Live app: https://tomato-live-anand.duckdns.org** (API docs at
[/docs](https://tomato-live-anand.duckdns.org/docs)). The demo password for all four accounts is
`TomatoDemo2026`. Pick a demo account on the sign-in page. The demo restaurant is in central Bengaluru (12.9716, 77.5946), and
the demo rider carries up to 2 orders.

## API

The full reference is at `/docs`, and as OpenAPI JSON at `/docs/json`.

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `POST /api/auth/register` | Anyone | Create a customer, restaurant or rider |
| `POST /api/auth/login` | Anyone | Get a token |
| `GET /api/auth/me` | Any role | The current account |
| `GET /api/restaurants` | Any role | Restaurants, nearest first with `?lat=&lng=` |
| `POST /api/orders` | Customer | Place an order. Needs an `Idempotency-Key` header |
| `GET /api/orders` | Any role | Your orders, newest first |
| `GET /api/orders/:id` | People in the order | The order and its history |
| `POST /api/orders/:id/status` | Depends on the move | Move the order to its next status |
| `POST /api/payments/webhook` | Payment provider | Signed payment events |
| `POST /api/payments/mock-checkout` | Customer | Demo only: the mock provider pays your order through the webhook. Exists when `MOCK_PAYMENTS_ENABLED=true` |
| `POST /api/riders/:id/location` | That rider | Report position, every 5 seconds |
| `GET /api/riders/:id` | That rider, admin | Position, online status, current orders |
| `GET /api/riders/:id/offers` | That rider, admin | Open offers: `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | Take the order, within 30 seconds |
| `POST /api/riders/:id/offers/:offerId/decline` | That rider | Pass the order to the next rider |
| `GET /api/orders/:id/track` | People in the order | Live status, rider position and ETA, as Server-Sent Events |
| `POST /api/support/ask` | Any role | Ask about an order in plain words: `{"question", "order_id"?}` |
| `GET /api/ops/delays` | Admin | Late and at-risk orders with the reasons, worst first |
| `GET /api/ops/surge` | Admin | Restaurants with orders waiting for a rider, and whether each area is in surge |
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

**Batching.** Before looking for the nearest rider, the worker looks for a rider who is already collecting an
order from the same restaurant, has a free slot, and whose drop is within 2 km of this one. That rider gets the
offer, marked `batched_with` the first order, and takes both on one ride. Capacity is still enforced the same
way, so a rider with capacity 2 never carries a third.

**Surge-aware assignment.** An area, the 5 km around a restaurant, is in surge when at least 3 orders there are
waiting with no rider and no open offer, and they outnumber the free rider slots. In surge, rides are shared
when the drops are up to 4 km apart instead of 2 km, so more riders carry two orders and fewer orders wait.
Offers made in surge are marked `surge: true`, and `GET /api/ops/surge` shows each area. Surge does not widen
the 5 km search radius.

| Setting | Default | Meaning |
| --- | --- | --- |
| `DISPATCH_RADIUS_METRES` | 5000 | Only riders this close to the restaurant are offered the order |
| `OFFER_TIMEOUT_SECONDS` | 30 | Time a rider has to accept |
| `RIDER_OFFLINE_AFTER_SECONDS` | 60 | Silence after which a rider is offline |
| `DISPATCH_CONCURRENCY` | 8 | Worker loops in each process |
| `DISPATCH_WORKER_ENABLED` | true | Set to false to run the worker only in `npm run worker` processes |
| `DISPATCH_BATCHING_ENABLED` | true | Set to false to always offer to the nearest rider |
| `BATCH_DROP_RADIUS_METRES` | 2000 | How close two drops must be to share a ride |
| `SURGE_BATCH_DROP_RADIUS_METRES` | 4000 | The same, in surge |
| `SURGE_MIN_WAITING` | 3 | Orders that must be waiting before an area can be in surge |

[ARCHITECTURE.md](ARCHITECTURE.md) explains how double assignment and over-capacity are prevented, and what was
measured.

### Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream for the customer, the restaurant, the assigned rider
or an admin. It uses SSE rather than a WebSocket because the updates only go one way, and SSE reconnects by
itself. Send the token in the `Authorization` header, never in the URL.

The first event is a snapshot. After that, an event is sent when the order changes (`status`) and when the rider
moves (`location`, checked every second). Every 15 seconds the stream also sends an `eta` event if the expected
arrival has moved by 30 seconds or more, or the rider has gone offline or come back. If not, it sends a
`: keep-alive` comment. Every event carries the whole state, so a client can replace what it shows each time.
The `data:` line is one line in the stream, wrapped here:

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
delivered" or "it is running late" must match the data. If the check fails, Groq is not configured, or a call to
Groq fails or takes more than 10 seconds, the reply is built from fixed sentences filled in from the same tools.
`answered_by` and `fallback_reason` say which happened:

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

### Rate limits

Limits are token buckets kept in memory. Over a limit, the reply is `429 RATE_LIMITED` with a `Retry-After`
header and the usual error body. They are high enough for the evaluation's load test, which may come from one
address and one customer.

| Limit | Applies to | Allows |
| --- | --- | --- |
| Login, per email | `POST /api/auth/login` | 20 tries, then 1 more every 15 seconds, from any address |
| Login, per address | `POST /api/auth/login` | 60 a minute |
| Registration, per address | `POST /api/auth/register` | 60 a minute |
| Support, per account | `POST /api/support/ask` | 20 questions, then 1 more every 6 seconds |
| Flood guard, per account | Every request with a token | 1000 at once, then 200 a second |

Set `RATE_LIMIT_ENABLED=false` to turn them off.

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

## Frontend

The React app in [frontend/](frontend) is served by the API at `/`. Sign in with a demo account, and open a
second private window to play another role at the same time.

| Role | What it does |
| --- | --- |
| Customer | Pick a restaurant and dishes, click the map to set the drop, place the order, pay with the mock provider, then follow the rider live with the ETA, the order's progress and the support chat |
| Restaurant | A board of new, preparing, ready and out-for-delivery orders. Accept is enabled once the order is paid |
| Rider | Go online to send your position every 2 seconds, accept or decline offers before they run out, and turn on auto-drive to follow the route, with pickup and delivery marked on arrival. Click the map to move yourself |
| Admin | Late orders with their reasons, surge areas, all orders, and support for any order |

The map uses OpenStreetMap tiles. The live page reads the tracking stream with `fetch`, so the token never goes
in a URL. Lists refresh every few seconds.

| Rider | Restaurant |
| --- | --- |
| ![The rider page: online, a delivery in progress, and the route on the map](docs/screenshots/rider.jpg) | ![The restaurant board with a new paid order](docs/screenshots/restaurant.jpg) |

## Simulator

`npm run simulate` in `backend/` runs the G2 scenario against any running API, local or live. It uses the eval
hook, so the API needs `EVAL_HOOKS_ENABLED=true`:

```bash
npm run simulate                                              # http://localhost:4000, secret from .env
npm run simulate -- --url https://<live URL> --secret <PAYMENT_WEBHOOK_SECRET>
```

It creates 10 restaurants, 50 customers and 100 riders around central Bengaluru. Over 60 seconds, customers
place 200 orders and pay through the signed webhook, or through mock checkout if no secret is given. Restaurants
accept them and mark them READY. Each rider pings its position, polls for offers, accepts, drives to the
restaurant, picks up, and delivers. Riders move at 300 km/h so a run takes about 3 minutes. `--orders`,
`--riders`, `--speed` and `--window` change the scenario.

At the end it reads every order back and reports deliveries, orders assigned more than once, orders accepted by
two riders, riders over capacity, shared rides, timings and HTTP errors. It exits with 1 if any order is
undelivered or any check fails. A local run of the full scenario delivered all 200 orders, each assigned once,
with no rider over capacity, 8 shared rides and no HTTP errors. A READY order reached a rider in a median of
0.55 s, which includes up to 1 s of the rider's own polling.

Against the live site on 27 Dec (60 orders, 30 riders, 5 restaurants): all 60 delivered, none assigned twice, no
rider over capacity, 4 shared rides and no HTTP errors. A READY order reached a rider in a median of 0.59 s
(p95 1.2 s). One order waited 30 s, because its first offer timed out and went to the next rider.

## Deployment

The live site runs on one AWS EC2 server in Sydney (`ap-southeast-2`). Docker Compose runs three containers from
[deploy/aws/compose.yml](deploy/aws/compose.yml):

- **The app**, built from the [Dockerfile](Dockerfile): the API, the dispatch worker, the tracking streams and
  the frontend. The image builds the frontend, then holds the API's sources, its runtime dependencies and the
  built frontend. Migrations run when it starts.
- **PostgreSQL 17**, with its data on a Docker volume.
- **Caddy**, which gets the HTTPS certificate from Let's Encrypt, renews it, and forwards requests to the app. It
  passes event streams through without buffering. It also replaces any `X-Forwarded-For` a client sends with the
  address it saw, so the rate limits key on the real client.

To deploy:

1. Launch an Ubuntu 24.04 instance (t3.small, or t3.micro), allow SSH, HTTP and HTTPS in its security group, and
   attach an Elastic IP so the address never changes.
2. Point a domain at the Elastic IP. A free [DuckDNS](https://www.duckdns.org) name works: `duckdns.org` is on
   the public suffix list, so each name gets its own Let's Encrypt limits.
3. On the server, for example through EC2 Instance Connect:

```bash
git clone https://github.com/INVgrimmjaw/India-AI-Open-Project.git
sudo bash India-AI-Open-Project/deploy/aws/setup.sh          # first time: asks for the domain and the secrets
sudo bash India-AI-Open-Project/deploy/aws/setup.sh update   # later: pulls the latest code and redeploys
```

[deploy/aws/setup.sh](deploy/aws/setup.sh) installs Docker and adds 2 GB of swap for the frontend build. It asks
once for the domain, the webhook secret, the demo password and the Groq key, and keeps them in
`deploy/aws/.env`, readable by root only and ignored by git. It generates the database password and the JWT
secret. Then it builds and starts the containers and checks `https://<domain>/health`. The containers restart
on failure and after a reboot, and their logs are capped at 30 MB each. To read the logs:
`sudo docker compose -f deploy/aws/compose.yml logs -f app`.

The app uses 16 database connections, and PostgreSQL allows 50. After the evaluation closes on 31 Jan, terminate
the instance and release the Elastic IP to stop the charges.

[deploy/gcp.sh](deploy/gcp.sh) deploys the same image to Google Cloud Run, with Cloud SQL and Secret Manager. It
was written first and has not been run.

## AI usage log

| Day | Tool | Used for |
| --- | --- | --- |
| 1 | Claude Code (Claude Opus 5.5) | Wrote the four-day plan, the backend code, the tests and these documents, working from the brief and the chosen stack (Node.js, PostgreSQL, React, Groq) |
| 2 | Claude Code (Claude Opus 5.5) | Wrote the rider location store, the dispatch worker and offers, the race and load tests, and updated these documents |
| 3 | Claude Code (Claude Opus 5.5) | Wrote live tracking, the ETA model, the delay rules, the Groq support module and its answer check, the tests, the Dockerfile and the Google Cloud deploy script, and updated these documents. Checked Groq's current models and Cloud Run's build permissions against their documentation |
| 4 | Claude Code (Claude Opus 5.5) | Wrote batching, surge-aware assignment, the rate limits, the restaurant list and mock checkout, the simulator, the React frontend, a browser test of all four roles, and the tests, and updated these documents |
| 27 Dec | Claude Code (Claude Opus 5.5) | Moved the deployment to AWS: wrote the EC2 setup script, the Compose file and the Caddy config. Tested the script with stand-in commands, and the app behind Caddy with the browser test. Checked which free DNS names are on the public suffix list, and updated these documents |
