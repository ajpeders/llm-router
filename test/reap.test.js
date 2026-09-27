"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { createReaper } = require("../src/reap");
const { Queue } = require("../src/queue");
const { Pool } = require("../src/pool");

function setup() {
  let t = 0;
  const pool = new Pool(["luna", "mac"], 1, () => t);
  pool.applyPoll("luna", { models: ["A"], loaded: [], slots: {} });
  pool.applyPoll("mac", { models: ["A"], loaded: [], slots: {} });
  const queue = new Queue(":memory:");
  const finished = [];
  const reaper = createReaper({ queue, pool, graceMs: 1000, onFinished: async (j) => { finished.push(j); }, now: () => t });
  return { pool, queue, reaper, finished, at: (v) => { t = v; } };
}

test("jobs for a model gone from every backend die after the grace period", async () => {
  const { pool, queue, reaper, finished, at } = setup();
  queue.submit({ model: "gone", request: {} }, 0);
  queue.submit({ model: "gone", request: {} }, 0);
  queue.submit({ model: "A", request: {} }, 0);
  await reaper.sweep();
  at(999);
  assert.deepStrictEqual(await reaper.sweep(), []);
  at(1000);
  const killed = await reaper.sweep();
  assert.strictEqual(killed.length, 2);
  assert.ok(killed.every((j) => j.status === "dead" && /no longer served/.test(j.error)));
  assert.strictEqual(finished.length, 2);
  assert.deepStrictEqual(queue.counts(), { pending: 1, running: 0, done: 0, dead: 2 });
  assert.ok(pool);
});

test("a model that comes back within the grace period resets the clock", async () => {
  const { pool, queue, reaper, at } = setup();
  queue.submit({ model: "B", request: {} }, 0);
  await reaper.sweep();
  at(500);
  pool.applyPoll("luna", { models: ["A", "B"], loaded: [], slots: {} });
  await reaper.sweep();
  pool.applyPoll("luna", { models: ["A"], loaded: [], slots: {} });
  at(1200);
  assert.deepStrictEqual(await reaper.sweep(), []);
  at(2200);
  assert.strictEqual((await reaper.sweep()).length, 1);
});

test("nothing dies while any backend is down: it may serve the model when back", async () => {
  const { pool, queue, reaper, at } = setup();
  queue.submit({ model: "macOnly", request: {} }, 0);
  for (let i = 0; i < 3; i++) pool.applyFailure("mac", 3);
  await reaper.sweep();
  at(5000);
  assert.deepStrictEqual(await reaper.sweep(), []);
  assert.strictEqual(queue.counts().pending, 1);
});

test("running jobs are left alone", async () => {
  const { queue, reaper, at } = setup();
  queue.submit({ model: "gone", request: {} }, 0);
  queue.claim("gone", 0);
  await reaper.sweep();
  at(5000);
  assert.deepStrictEqual(await reaper.sweep(), []);
  assert.strictEqual(queue.counts().running, 1);
});
