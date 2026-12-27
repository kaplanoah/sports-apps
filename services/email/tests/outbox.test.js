import test from "node:test";
import assert from "node:assert/strict";
import { createTestOutbox } from "./fake-outbox.js";
import { EmailOutbox } from "../worker/src/outbox.js";

const ID = "23428fa1-9250-4f13-b567-c094f8bdc448";
const SUBMISSION = {
  id: ID,
  app: "mlb",
  category: "bug",
  message: "A score stopped changing",
  email: "fan@example.com",
  screenshot: null,
};

const HOUR_MS = 60 * 60 * 1000;
const createOutbox = () => createTestOutbox(SUBMISSION);
const readStatus = async (box) => (await box.outbox.readStatus()).json();

test("durable acceptance includes payload and alarm; concurrent retries create one report", async () => {
  const box = createOutbox();
  const responses = await Promise.all([box.submit(), box.submit(), box.submit()]);
  assert.deepEqual(
    responses.map(({ status }) => status),
    [202, 200, 200],
  );
  assert.equal((await box.ctx.storage.list({ prefix: "pending:" })).size, 1);
  assert.ok(await box.ctx.storage.getAlarm());
  assert.equal(box.calls.length, 0);
  assert.equal((await box.submit({ ...SUBMISSION, message: "different" })).status, 409);
});

test("a waiting report is kept encrypted, its sender only as the Worker's own hash, and is sent as written", async () => {
  const box = createOutbox();
  await box.submit();
  const stored = JSON.stringify([...box.values]);
  for (const text of [SUBMISSION.message, SUBMISSION.email, "hashed-sender"])
    assert.ok(!stored.includes(text), text);
  await box.wake();
  const sent = box.calls[0].init.body;
  assert.ok(sent.includes(SUBMISSION.message) && sent.includes(SUBMISSION.email));
});

test("a report an earlier release stored plain is encrypted as the outbox starts, and still sends", async () => {
  const box = createOutbox();
  await box.submit();
  const chunk = `payload:mlb/${ID}:0`;
  const text = JSON.stringify({ ...SUBMISSION, from: "a@example.com", to: "b@example.com" });
  box.values.set(chunk, text);
  const restarted = new EmailOutbox(box.ctx, box.env, box.options);
  await box.ctx.blockConcurrencyWhile(async () => {});
  assert.deepEqual(Object.keys(box.values.get(chunk)), ["encrypted"]);
  box.clock.now = await box.ctx.storage.getAlarm();
  await restarted.alarm();
  assert.ok(box.calls[0].init.body.includes(SUBMISSION.message));
});

test("a failed durable write never creates an acceptance receipt", async () => {
  const box = createOutbox();
  box.rejectWrites();
  await assert.rejects(box.submit());
  assert.equal(box.values.size, 0);
  assert.equal(await box.ctx.storage.getAlarm(), null);
});

test("a failed alarm rolls back the payload and receipt before acceptance", async () => {
  const box = createOutbox();
  box.rejectAlarms();
  await assert.rejects(box.submit());
  assert.equal(box.values.size, 0);
});

test("opened or clicked email confirms delivery even when tracking was enabled", async () => {
  for (const state of ["opened", "clicked"]) {
    const box = createOutbox();
    await box.submit();
    await box.wake();
    box.setProvider(async () => Response.json({ last_event: state }));
    await box.wake();
    assert.equal(box.values.has(`pending:mlb/${ID}`), false);
  }
});

test("an accepted email is never resent when delivery checks fail or expire", async () => {
  const box = createOutbox();
  await box.submit();
  await box.wake();
  box.setProvider(async () => new Response(null, { status: 503 }));
  await box.wake();
  assert.equal(box.calls.filter(({ init }) => init.method === "POST").length, 1);
  box.clock.now += 7 * 24 * 60 * 60 * 1000;
  await box.outbox.alarm();
  assert.equal(box.values.get(`pending:mlb/${ID}`).state, "attention");
});

const LARGEST_SUBMISSION = {
  ...SUBMISSION,
  diagnostics: "\u{1f3c0}".repeat(40000),
  screenshot: { filename: "screenshot.png", type: "image/png", content: "x".repeat(2800000) },
};

test("screenshots and Unicode reports fit storage value limits and reconstruct exactly", async () => {
  const box = createOutbox();
  await box.submit(LARGEST_SUBMISSION);
  const report = box.values.get(`pending:mlb/${ID}`);
  assert.ok(report.chunks > 128);
  assert.deepEqual(await box.outbox.readSubmission(report), {
    ...LARGEST_SUBMISSION,
    app: "mlb",
    from: box.env.CONTACT_FROM,
    to: box.env.CONTACT_TO,
  });
});

test("a delivered report with a largest screenshot leaves none of its payload behind", async () => {
  const box = createOutbox();
  await box.submit(LARGEST_SUBMISSION);
  await box.wake();
  box.setProvider(async () => Response.json({ last_event: "delivered" }));
  await box.wake();
  assert.equal(box.values.has(`pending:mlb/${ID}`), false);
  assert.equal((await box.ctx.storage.list({ prefix: "payload:" })).size, 0);
});

test("provider acceptance remains pending until delivery is confirmed, then private payload is removed", async () => {
  const box = createOutbox();
  await box.submit();
  await box.wake();
  assert.equal(box.values.get(`pending:mlb/${ID}`).state, "accepted-by-provider");
  assert.match(JSON.parse(box.calls[0].init.body).subject, /^MLB: Bug report/);
  box.setProvider(async () => Response.json({ last_event: "delivered" }));
  await box.wake();
  assert.equal(box.values.has(`pending:mlb/${ID}`), false);
  assert.equal((await box.ctx.storage.list({ prefix: "payload:" })).size, 0);
  assert.ok(box.values.has(`receipt:mlb/${ID}`));
  assert.equal((await box.submit()).status, 200);
  assert.equal(box.calls.length, 2);
});

test("uncertain provider responses survive a restart and retry with the same mail identifier and frozen recipient", async () => {
  const box = createOutbox();
  box.setProvider(async () => {
    throw new Error("connection-lost-after-send");
  });
  await box.submit();
  await box.wake();
  assert.ok(await box.ctx.storage.getAlarm());
  const restarted = new EmailOutbox(
    box.ctx,
    { ...box.env, CONTACT_TO: "changed@example.com" },
    box.options,
  );
  box.clock.now = await box.ctx.storage.getAlarm();
  box.setProvider(async () => Response.json({ id: "provider-id" }));
  await restarted.alarm();
  assert.equal(box.calls.length, 2);
  assert.equal(
    box.calls[0].init.headers["idempotency-key"],
    box.calls[1].init.headers["idempotency-key"],
  );
  assert.equal(box.calls[0].init.body, box.calls[1].init.body);
});

test("provider outages keep retrying; uncertainty stops before the provider deduplication window expires", async () => {
  const box = createOutbox();
  box.setProvider(async () => new Response(null, { status: 503 }));
  await box.submit();
  await box.wake();
  await box.wake();
  assert.equal(box.calls.length, 2);
  box.clock.now += 23 * 60 * 60 * 1000;
  await box.outbox.alarm();
  assert.equal(box.calls.length, 2);
  assert.equal(box.values.get(`pending:mlb/${ID}`).state, "attention");
  assert.equal((await readStatus(box)).ok, false);
});

test("a bounce pauses the report, drops its payload, and asks for attention for a week", async () => {
  const box = createOutbox();
  await box.submit();
  await box.wake();
  box.setProvider(async () => Response.json({ last_event: "bounced" }));
  await box.wake();
  assert.equal(box.values.get(`pending:mlb/${ID}`).state, "attention");
  assert.equal((await box.ctx.storage.list({ prefix: "payload:" })).size, 0);
  assert.equal((await readStatus(box)).ok, false);
  const pausedAt = box.clock.now;
  await box.wake();
  assert.ok(box.values.has(`pending:mlb/${ID}`));
  await box.wake();
  assert.equal(box.clock.now - pausedAt, 7 * 24 * HOUR_MS);
  assert.equal(box.values.has(`pending:mlb/${ID}`), false);
  assert.ok(box.values.has(`receipt:mlb/${ID}`));
  assert.equal((await readStatus(box)).ok, true);
});

test("paused reports leave room in their league's queue", async () => {
  const box = createOutbox();
  for (let index = 0; index < 100; index += 1)
    box.values.set(`pending:${index}`, {
      app: "mlb",
      createdAt: box.clock.now,
      nextAt: box.clock.now + HOUR_MS,
      state: "attention",
    });
  assert.equal((await box.submit()).status, 202);
});

test("a sender's hourly count is forgotten after its hour with nothing else pending", async () => {
  const box = createOutbox();
  await box.submit();
  await box.wake();
  box.setProvider(async () => Response.json({ last_event: "delivered" }));
  await box.wake();
  assert.equal(box.values.has(`pending:mlb/${ID}`), false);
  const countsSender = () => [...box.values.keys()].some((key) => key.startsWith("sender:mlb:"));
  assert.ok(countsSender());
  await box.wake();
  assert.equal(countsSender(), false);
  assert.equal(await box.ctx.storage.getAlarm(), null);
});

test("abuse limits new submissions but never prevent a saved report's retry", async () => {
  const box = createOutbox();
  for (let index = 0; index < 5; index += 1)
    assert.equal(
      (await box.submit({ ...SUBMISSION, id: `${ID.slice(0, -1)}${index}` })).status,
      202,
    );
  assert.equal((await box.submit()).status, 429);
  assert.equal((await box.submit({ ...SUBMISSION, id: `${ID.slice(0, -1)}0` })).status, 200);
  box.clock.now += 60 * 60 * 1000;
  assert.equal((await box.submit()).status, 202);
});

test("a full queue rejects new reports and an hour-old report asks for attention", async () => {
  const box = createOutbox();
  for (let index = 0; index < 100; index += 1)
    box.values.set(`pending:${index}`, { app: "mlb", createdAt: box.clock.now, state: "queued" });
  assert.equal((await box.submit()).status, 429);
  assert.deepEqual(await readStatus(box), { ok: true });
  box.clock.now += HOUR_MS + 1;
  assert.deepEqual(await readStatus(box), { ok: false });
});
