// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { merge_worker_host_functions } from "../src/dylink_process.ts";

const host = () => 0;
const map = (module: string, name: string, fn: CallableFunction = host) =>
  new Map([[module, new Map([[name, fn]])]]);

test("Worker host functions merge disjoint providers and reject duplicates", () => {
  const first = () => 1;
  const second = () => 2;
  const merged = merge_worker_host_functions(
    undefined,
    map("example_v1", "first", first),
    map("example_v1", "second", second),
  );
  assert.equal(merged?.get("example_v1")?.get("first"), first);
  assert.equal(merged?.get("example_v1")?.get("second"), second);
  assert.throws(
    () =>
      merge_worker_host_functions(
        undefined,
        map("example_v1", "same", first),
        map("example_v1", "same", second),
      ),
    /duplicate Worker host function example_v1\.same/,
  );
});

test("Worker host providers cannot extend the built-in user poll namespaces", () => {
  const userPoll = {
    checkpoint: host,
    threadPointer: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
  };
  const merged = merge_worker_host_functions(userPoll, undefined, undefined);
  assert.equal(merged?.get("linux_user_poll_v1")?.get("checkpoint"), host);
  assert.throws(
    () => merge_worker_host_functions(userPoll, map("linux_user_poll_v1", "checkpoint"), undefined),
    /reserved namespace linux_user_poll_v1/,
  );
  assert.throws(
    () => merge_worker_host_functions(undefined, undefined, map("linux_user_poll_v2", "extra")),
    /reserved namespace linux_user_poll_v2/,
  );
});

test("empty optional host function sets leave the legacy path unchanged", () => {
  assert.equal(merge_worker_host_functions(undefined, undefined, undefined), undefined);
  assert.equal(merge_worker_host_functions(undefined, new Map(), new Map()), undefined);
});
