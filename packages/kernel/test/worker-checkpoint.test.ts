// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { WorkerCheckpoint } from "../src/worker-checkpoint.ts";

test("only a Worker without membership skips its receiver across admission and retirement", () => {
  const owner = new WorkerCheckpoint<{ status: number }>();
  const peer = new WorkerCheckpoint<object>();
  let calls = 0;
  const run = owner.bind(() => {
    calls++;
    return owner.membership!.status;
  });
  peer.membership = {};
  const receive = peer.bind(() => 1);
  assert.equal(run(), 0);
  assert.equal(receive(), 1);
  assert.equal(calls, 0);

  const token = { status: 0 };
  owner.membership = token;
  assert.equal(run(), 0);
  token.status = 2;
  assert.equal(run(), 2);
  owner.membership = { status: 1 };
  assert.equal(run(), 1);
  owner.membership = null;
  assert.equal(run(), 0);
  assert.equal(receive(), 1);
  assert.equal(calls, 3);
});

test("a failed receiver step stays armed until the owner retires it", () => {
  const slot = new WorkerCheckpoint<object>();
  slot.membership = {};
  const failure = new Error("invalid receiver status");
  const check = slot.bind(() => {
    throw failure;
  });
  assert.throws(check, (error) => error === failure);
  assert.throws(check, (error) => error === failure);
  slot.membership = null;
  assert.equal(check(), 0);
});
