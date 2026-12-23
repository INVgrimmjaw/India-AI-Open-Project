import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { orderBody, startApp } from "./helpers.ts";

type Reply = object | number;
type Step = (body: { messages: { role: string; content: string | null }[]; tools: object[] }) => Reply;

/** Plays Groq: answers each request with the next scripted step, and keeps what it was sent. */
async function fakeGroq() {
  const state = { script: [] as Step[], requests: [] as { headers: IncomingHttpHeaders; body: Parameters<Step>[0] }[] };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    state.requests.push({ headers: request.headers, body });
    const step = state.script[state.requests.length - 1];
    const reply = step ? step(body) : 500;
    if (typeof reply === "number") {
      response.writeHead(reply).end("scripted failure");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ model: "fake-model", choices: [{ message: reply }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    play(...script: Step[]) {
      state.script = script;
      state.requests = [];
    },
    get requests() {
      return state.requests;
    },
  };
}

const callTool = (name: string, args: object) => () => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id: `call_${randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const say = (content: string) => () => ({ role: "assistant", content });
/** The tool results the model was sent, parsed. */
const toolResults = (body: Parameters<Step>[0]) =>
  body.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content!));

const rules = await startApp();
const groq = await fakeGroq();
const ai = await startApp({ groq: { apiKey: "test-key", model: "fake-model", baseUrl: groq.url, timeoutMs: 2000 } });
const { call, pool, sendWebhook, createActors, createAdmin, dispatcher } = rules;

/** A placed, paid and accepted order: the restaurant is preparing it. */
async function preparingOrder() {
  const actors = await createActors({ restaurants: 1, customers: 1 });
  const [customer, restaurant] = [actors.customers[0]!, actors.restaurants[0]!];
  const placed = await call("POST", "/api/orders", customer.token, orderBody(restaurant.id), {
    "idempotency-key": randomUUID(),
  });
  const order = placed.body as { id: string; total: number };
  await sendWebhook(
    JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total },
    }),
  );
  await call("POST", `/api/orders/${order.id}/status`, restaurant.token, { status: "ACCEPTED" });
  return { customer, restaurant, order };
}

/**
 * An order that has been READY for 40 minutes with no rider anywhere near: its history is moved
 * 40 minutes into the past after the worker has looked once and found nobody.
 */
async function lateOrder() {
  const actors = await createActors({ restaurants: 1, customers: 1 });
  const [customer, restaurant] = [actors.customers[0]!, actors.restaurants[0]!];
  const order = await rules.readyOrder(customer, restaurant);
  await dispatcher.drain();
  await pool.query("UPDATE order_events SET created_at = created_at - interval '40 minutes' WHERE order_id = $1", [
    order.id,
  ]);
  await pool.query(
    "UPDATE orders SET created_at = created_at - interval '40 minutes', promised_at = promised_at - interval '40 minutes' WHERE id = $1",
    [order.id],
  );
  return { customer, order };
}

const ask = (app: typeof rules, token: string, body: object) => app.call("POST", "/api/support/ask", token, body);

test("without an AI key, the rules answer from the order's real status, found through the tools", async () => {
  const { customer, order } = await preparingOrder();
  const { status, body } = await ask(rules, customer.token, { question: "Where is my order?" });
  assert.equal(status, 200);
  assert.deepEqual([body.answered_by, body.fallback_reason, body.model], ["rules", "AI_NOT_CONFIGURED", null]);
  assert.equal(body.order_id, order.id);
  assert.equal(body.facts.status, "ACCEPTED");
  assert.match(body.answer, /preparing your food/);
  assert.deepEqual(
    body.tool_calls.map((toolCall: { name: string }) => toolCall.name),
    ["list_my_orders", "get_order_status"],
  );
});

test("asked why it is late, the rules name the step that ran over", async () => {
  const { customer, order } = await lateOrder();
  const { body } = await ask(rules, customer.token, { question: "Why is my order so late?", order_id: order.id });
  assert.equal(body.facts.is_late, true);
  assert.ok(body.facts.minutes_late >= 20, String(body.facts.minutes_late));
  assert.equal(body.facts.primary_reason, "NO_RIDER_AVAILABLE");
  assert.match(body.answer, /running about \d+ minutes late\. No rider was free near the restaurant/);
  assert.deepEqual(
    body.tool_calls.map((toolCall: { name: string }) => toolCall.name),
    ["get_order_status", "get_delay_reasons"],
  );
});

test("the model answers through tool calls that return real order data", async () => {
  const { customer, order } = await preparingOrder();
  groq.play(
    callTool("get_order_status", { order_id: order.id }),
    say("The restaurant is preparing your food. It should reach you in about 30 minutes."),
  );
  const { body } = await ask(ai, customer.token, { question: "Where is my order?", order_id: order.id });

  assert.deepEqual([body.answered_by, body.model, body.fallback_reason], ["groq", "fake-model", null]);
  assert.equal(body.answer, "The restaurant is preparing your food. It should reach you in about 30 minutes.");
  assert.deepEqual(body.tool_calls, [{ name: "get_order_status", arguments: { order_id: order.id } }]);

  const [first, second] = groq.requests;
  assert.equal(first!.headers.authorization, "Bearer test-key");
  assert.deepEqual(
    first!.body.tools.map((tool) => (tool as { function: { name: string } }).function.name),
    ["list_my_orders", "get_order_status", "get_delay_reasons"],
  );
  assert.match(first!.body.messages[0]!.content!, /Never guess or invent a status/);
  // What the model was given came from the database.
  const [result] = toolResults(second!.body);
  assert.deepEqual([result.order_id, result.status, result.payment_status], [order.id, "ACCEPTED", "PAID"]);
});

test("an answer claiming a status the order is not in is replaced by the rules answer", async () => {
  const { customer, order } = await preparingOrder();
  groq.play(callTool("get_order_status", { order_id: order.id }), say("Good news: your order has been delivered!"));
  const { body } = await ask(ai, customer.token, { question: "Where is my order?", order_id: order.id });
  assert.deepEqual([body.answered_by, body.fallback_reason], ["rules", "UNSUPPORTED_STATUS_CLAIM"]);
  assert.match(body.answer, /preparing your food/);
  assert.doesNotMatch(body.answer, /delivered/);
});

test("an answer given without reading the order is not trusted", async () => {
  const { customer, order } = await preparingOrder();
  groq.play(say("Your order is on its way to you."));
  const { body } = await ask(ai, customer.token, { question: "Where is my order?", order_id: order.id });
  assert.deepEqual([body.answered_by, body.fallback_reason], ["rules", "ORDER_NOT_CHECKED"]);
});

test("when Groq fails, the rules still answer", async () => {
  const { customer } = await preparingOrder();
  groq.play(() => 503);
  const { status, body } = await ask(ai, customer.token, { question: "Where is my order?" });
  assert.equal(status, 200);
  assert.deepEqual([body.answered_by, body.fallback_reason], ["rules", "AI_UNAVAILABLE"]);
  assert.equal(body.facts.status, "ACCEPTED");
});

test("the tools will not read another customer's order, even when the model asks for it", async () => {
  const mine = await preparingOrder();
  const theirs = await lateOrder();
  groq.play(callTool("get_order_status", { order_id: theirs.order.id }), say("I could not find that order."));
  const { body } = await ask(ai, mine.customer.token, { question: `Where is order ${theirs.order.id}?` });

  const [result] = toolResults(groq.requests[1]!.body);
  assert.deepEqual(result, {
    error: "ORDER_NOT_FOUND",
    message: "There is no order with this id on the caller's account.",
  });
  // Nothing about the other order reached the model or the caller.
  assert.doesNotMatch(JSON.stringify(groq.requests[1]!.body.messages), /READY/);
  assert.notEqual(body.order_id, theirs.order.id);
});

test("asking about someone else's order by id is refused before anything is read", async () => {
  const mine = await preparingOrder();
  const theirs = await preparingOrder();
  const { status, body } = await ask(rules, mine.customer.token, {
    question: "Where is it?",
    order_id: theirs.order.id,
  });
  assert.equal(status, 403);
  assert.equal(body.error.code, "FORBIDDEN");
  assert.equal((await ask(rules, mine.customer.token, { question: "" })).status, 400);
});

test("a customer with no orders is told so", async () => {
  const customer = (await createActors({ customers: 1 })).customers[0]!;
  const { body } = await ask(rules, customer.token, { question: "Where is my order?" });
  assert.equal(body.answer, "I could not find any orders on your account.");
  assert.deepEqual([body.order_id, body.facts], [null, null]);
});

test("ops see late orders with their reasons, worst first; other roles cannot", async () => {
  const { customer, order } = await lateOrder();
  const admin = await createAdmin();
  const { status, body } = await call("GET", "/api/ops/delays", admin.token);
  assert.equal(status, 200);
  const entry = body.orders.find((candidate: { order_id: string }) => candidate.order_id === order.id);
  assert.ok(entry, "the late order is listed");
  assert.deepEqual([entry.is_late, entry.primary_reason], [true, "NO_RIDER_AVAILABLE"]);
  assert.ok(body.by_reason.NO_RIDER_AVAILABLE >= 1);
  const lateness = body.orders.map((candidate: { minutes_late: number }) => candidate.minutes_late);
  assert.deepEqual(
    lateness,
    [...lateness].sort((a, b) => b - a),
  );
  assert.equal((await call("GET", "/api/ops/delays", customer.token)).status, 403);
});
