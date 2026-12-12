// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { HALT_KERNEL } from "../src/kernel-halt.ts";
import {
  bind_kernel_syscall64,
  call_kernel_entry,
  kernel_entry_active,
} from "../src/signal-stack.ts";
import { bind_syscall64 } from "../src/syscall-entry.ts";

test("wasm64 syscall frames share nesting with callbacks and unwind to the live caller", () => {
  const original = (1n << 52n) + 7n;
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, original);
  let phase = 1;
  const irq: number[] = [];
  let restores = 0;
  let failure: unknown;
  const kernel = {
    __stack_pointer: stack,
    user_context_v1(mode: number) {
      const prior = phase;
      if (mode !== 2) {
        phase = mode;
        if (irq.length === 0) {
          assert.equal(kernel_entry_active(kernel), false);
          restores++;
        }
      }
      return prior;
    },
    callback_irq_save_v1() {
      irq.push(1);
      return 1;
    },
    callback_irq_restore_v1(flags: number) {
      assert.equal(irq.pop(), flags);
    },
  };
  const peer = bind_kernel_syscall64(kernel, () => {
    assert.equal(irq.length, 1);
    assert.ok(kernel_entry_active(kernel));
    call_kernel_entry(kernel, "i64", () => assert.equal(irq.length, 2));
  });
  const dispatch = bind_syscall64(
    (nr) => {
      assert.equal(nr, 173n);
      assert.ok(kernel_entry_active(kernel));
      stack.value = 9000n;
      phase = 0;
      peer();
      assert.equal(irq.length, 0);
      assert.equal(stack.value, 9000n);
      if (failure) throw failure;
      stack.value = original;
      return -7n;
    },
    () => assert.fail(),
    (_, invoke) => invoke(),
    (invoke) => bind_kernel_syscall64(kernel, invoke),
  );
  const run = () => dispatch(173n, 0n, 0n, 0n, 0n, 0n, 0n);
  for (failure of [{ jump: true }, new WebAssembly.RuntimeError("trap"), HALT_KERNEL, null]) {
    phase = 1;
    restores = 0;
    if (failure) assert.throws(run, (e) => e === failure);
    else assert.equal(run(), -7n);
    assert.equal(phase, failure === HALT_KERNEL ? 0 : 1);
    assert.equal(restores, failure === HALT_KERNEL ? 0 : 1);
    assert.equal(stack.value, original);
    assert.equal(kernel_entry_active(kernel), false);
  }
});

test("invalid phases and a throwing restore do not replay the syscall or poison the next entry", () => {
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, 77n);
  const failure = new Error("restore");
  let mode = "invalid query";
  let calls = 0;
  let restores = 0;
  const kernel = {
    __stack_pointer: stack,
    user_context_v1(op: number) {
      if (op === 2) return mode === "invalid query" ? -1 : 0;
      assert.equal(op, 0);
      assert.equal(kernel_entry_active(kernel), false);
      restores++;
      if (mode === "invalid restore") return 2;
      if (mode === "throw") {
        stack.value = 42n;
        throw failure;
      }
      return 1;
    },
  };
  const run = bind_kernel_syscall64(kernel, () => {
    calls++;
  });
  assert.throws(run, /invalid user context/);
  assert.equal(calls, 0);
  mode = "invalid restore";
  assert.throws(run, /invalid user context/);
  mode = "throw";
  assert.throws(run, (e) => e === failure);
  assert.equal(stack.value, 77n);
  mode = "valid";
  run();
  assert.equal(calls, 3);
  assert.equal(restores, 3);
  assert.equal(kernel_entry_active(kernel), false);
  bind_kernel_syscall64({}, () => {
    calls++;
  })();
  assert.equal(calls, 4);
});
