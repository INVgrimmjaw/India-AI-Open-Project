# Tomato Live

Order dispatch and live tracking backend for a food delivery service, built with Node.js and PostgreSQL.

This is a four-day build. **Day 1 is complete**: accounts and roles, the order lifecycle, and payments.
Dispatch, live tracking, AI support and the React frontend are planned and not built yet. See
[docs/PLAN.md](docs/PLAN.md) for the schedule and [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

## Feature status

| Item | Feature | Status |
| --- | --- | --- |
| M1 | JWT auth, four roles, validation, one error format | Done |
| M2 | Order state machine, cancellation rules, idempotent creation | Done |
| M3 | Rider locations, offline after 60 seconds | Planned, day 2 |
| M4 | Dispatch worker, 30 second offers, safe under concurrency | Planned, day 2 |
| M5 | Live tracking over SSE, with ETA | Planned, day 3 |
| M6 | Signed payment webhook, idempotent, payment before acceptance | Done |
| M7 | AI support with Groq tool calls | Planned, day 3 |
| G1 | Integration tests for dispatch races | Planned, day 2 |
| G2 | Simulator: 200 orders, 100 riders | Planned, day 4 |
| Bonus | Batching, surge-aware assignment, rate limiting | Planned, day 4 |

## Setup

You need Node.js 24 or newer, and PostgreSQL 14 or newer. Docker is the easiest way to get PostgreSQL.

```bash
docker compose up -d --wait      # PostgreSQL on port 5433, with a dev and a test database

cd backend
npm install
cp .env.example .env             # then fill in JWT_SECRET, PAYMENT_WEBHOOK_SECRET and SEED_PASSWORD
npm run seed                     # creates the tables and one demo login per role
npm run dev                      # http://localhost:4000, API docs at /docs
```

To use your own PostgreSQL instead, create two empty databases and set `DATABASE_URL` and
`TEST_DATABASE_URL` in `.env`.

| Command (in `backend/`) | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when a file changes |
| `npm start` | Start the API; it applies pending migrations first |
| `npm test` | Run all tests against `TEST_DATABASE_URL` |
| `npm run typecheck` | Check types. Node runs the TypeScript files directly, so there is no build step |
| `npm run seed` | Create the demo accounts |
| `npm run mock:pay -- <order_id> <amount>` | Act as the payment provider and send a signed webhook |

Every setting is described in [backend/.env.example](backend/.env.example).

## Test logins

`npm run seed` creates these accounts. They all use the password you set as `SEED_PASSWORD`.

| Role | Email |
| --- | --- |
| Admin | `admin@tomato.example` |
| Customer | `customer@tomato.example` |
| Restaurant | `restaurant@tomato.example` |
| Rider | `rider@tomato.example` |

The live URL and its demo password will be added here when the first deployment goes up on day 3.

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
| READY | PICKED_UP | The assigned rider |
| PICKED_UP | DELIVERED | The assigned rider |
| PLACED | CANCELLED | Customer or restaurant |
| ACCEPTED | CANCELLED | Restaurant |
| READY | CANCELLED | Admin only |

An admin can make any of these moves. Anything else is a `409 INVALID_TRANSITION`. Cancelling a paid order sets
its `payment_status` to `REFUND_DUE`.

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

## AI usage log

| Day | Tool | Used for |
| --- | --- | --- |
| 1 | Claude Code (Claude Opus 5.5) | Wrote the four-day plan, the backend code, the tests and these documents, working from the brief and the chosen stack (Node.js, PostgreSQL, React, Groq) |
