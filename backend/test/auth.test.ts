import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { NEAR, startApp } from "./helpers.ts";

const { app, call } = await startApp();

const newAccount = (role: string, extra: object = {}) => ({
  role,
  name: "Asha",
  email: `Asha.${randomUUID()}@Example.com`,
  password: "correct horse",
  ...extra,
});

test("register, login and read the account back", async () => {
  const account = newAccount("customer");
  const registered = await call("POST", "/api/auth/register", undefined, account);
  assert.equal(registered.status, 201);
  assert.equal(registered.body.user.role, "customer");
  assert.equal(registered.body.user.password_hash, undefined);

  // The email is matched without regard to upper or lower case.
  const login = await call("POST", "/api/auth/login", undefined, {
    email: account.email.toUpperCase(),
    password: account.password,
  });
  assert.equal(login.status, 200);
  const me = await call("GET", "/api/auth/me", login.body.token);
  assert.equal(me.body.id, registered.body.user.id);
});

test("a wrong password and an unknown email get the same answer", async () => {
  const account = newAccount("customer");
  await call("POST", "/api/auth/register", undefined, account);
  const wrong = await call("POST", "/api/auth/login", undefined, { email: account.email, password: "wrong password" });
  const unknown = await call("POST", "/api/auth/login", undefined, { email: "nobody@example.com", password: "wrong password" });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.body.error, unknown.body.error);
});

test("an email can be registered once", async () => {
  const account = newAccount("customer");
  const results = await Promise.all([
    call("POST", "/api/auth/register", undefined, account),
    call("POST", "/api/auth/register", undefined, account),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
});

test("nobody can register as an admin, and a restaurant needs a location", async () => {
  const admin = await call("POST", "/api/auth/register", undefined, newAccount("admin"));
  assert.equal(admin.status, 400);
  const nowhere = await call("POST", "/api/auth/register", undefined, newAccount("restaurant"));
  assert.equal(nowhere.status, 400);
  const placed = await call("POST", "/api/auth/register", undefined, newAccount("restaurant", { location: NEAR }));
  assert.equal(placed.status, 201);
});

test("missing, altered, expired and unsigned tokens are refused", async () => {
  const { body } = await call("POST", "/api/auth/register", undefined, newAccount("customer"));
  const [header, payload, signature] = body.token.split(".");
  const asAdmin = Buffer.from(JSON.stringify({ sub: body.user.id, role: "admin" })).toString("base64url");
  const noAlgorithm = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const expired = app.jwt.sign({ sub: body.user.id, role: "customer", iat: 1 } as never, { expiresIn: "1s" });

  for (const token of [undefined, "nonsense", `${header}.${asAdmin}.${signature}`, `${noAlgorithm}.${payload}.`, expired]) {
    const response = await call("GET", "/api/auth/me", token);
    assert.equal(response.status, 401, String(token));
    assert.equal(response.body.error.code, "UNAUTHORIZED");
  }
});

test("every kind of failure uses the same error format", async () => {
  const invalidJson = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { "content-type": "application/json" },
    payload: "{nope",
  });
  const responses = [
    await call("GET", "/api/nothing-here"),
    await call("POST", "/api/auth/login", undefined, { email: "not-an-email", password: "12345678" }),
    await call("GET", "/api/auth/me"),
    { status: invalidJson.statusCode, body: invalidJson.json() },
  ];
  assert.deepEqual(responses.map((response) => response.status), [404, 400, 401, 400]);
  for (const { body } of responses) {
    assert.equal(typeof body.error.code, "string");
    assert.equal(typeof body.error.message, "string");
    assert.equal(typeof body.request_id, "string");
  }
  assert.equal(responses[1]!.body.error.details[0].field, "body.email");
});
