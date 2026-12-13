// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { create_wasm_halt, HALT_KERNEL } from "../src/kernel-halt.ts";
import {
  call_kernel_entry,
  direct_kernel_frame64,
  kernel_entry_active,
  recover_unwound_kernel_frame,
} from "../src/signal-stack.ts";
import { bind_direct_syscall64 } from "../src/syscall-entry.ts";
import { user_poll_thread } from "../src/user-poll.ts";
import { WorkerCheckpoint } from "../src/worker-checkpoint.ts";
import type { Instance } from "../src/wasm.ts";

type Syscall = Instance["exports"]["syscall"];
const args = [-1n, 1n << 60n, -1n << 63n, 0x123456789abcdefn, 0n, 33n] as const;

function makeKernelExports(initialPhase = 1, initialStack = (1n << 52n) + 7n) {
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, initialStack);
  let phase = initialPhase;
  const contextCalls: number[] = [];
  const exports = {
    __stack_pointer: stack,
    user_context_v1(mode: number) {
      contextCalls.push(mode);
      const prior = phase;
      if (mode !== 2) phase = mode;
      return prior;
    },
  };
  return {
    exports,
    stack,
    contextCalls,
    getPhase: () => phase,
    setPhase: (p: number) => {
      phase = p;
    },
  };
}

test("direct wasm64 syscall runs without slow-path calls and skips redundant user-phase restore", () => {
  const k = makeKernelExports(1);
  const frame = direct_kernel_frame64(k.exports);
  assert.ok(frame);
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  let slowCalls = 0;
  const expected = -(1n << 60n) + 7n;
  const dispatch = bind_direct_syscall64({
    kernel: (nr, ...rest) => {
      assert.ok(kernel_entry_active(k.exports));
      assert.deepEqual(rest, args);
      if (nr === 173n) return expected;
      return nr;
    },
    slow: () => {
      slowCalls++;
      return -95n;
    },
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: false,
  });
  assert.ok(dispatch);

  for (const nr of [0n, 63n, 173n, 178n, 0x7fffffffn]) {
    assert.equal(dispatch(nr, ...args), nr === 173n ? expected : nr);
  }
  assert.equal(slowCalls, 0);
  // phase===1 on entry: only user_context_v1(2) query per syscall, no restore(1).
  assert.deepEqual(k.contextCalls, [2, 2, 2, 2, 2]);
  assert.equal(kernel_entry_active(k.exports), false);

  // phase===0 on entry (e.g. callback phase): restores user_context_v1(0) on return.
  k.setPhase(0);
  k.contextCalls.length = 0;
  assert.equal(dispatch(173n, ...args), expected);
  assert.deepEqual(k.contextCalls, [2, 0]);
  assert.equal(k.getPhase(), 0);
  assert.equal(kernel_entry_active(k.exports), false);
});

test("direct wasm64 routes special syscalls, active depth, stage, and checkpoint membership to slow", () => {
  const k = makeKernelExports(1);
  const frame = direct_kernel_frame64(k.exports)!;
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  const slowSeen: bigint[] = [];
  let dispatch: Syscall | null = null;

  dispatch = bind_direct_syscall64({
    kernel: (nr) => {
      if (nr === 63n) {
        // Nested syscall while stage===1 must route to slow.
        assert.equal(dispatch!(173n, ...args), -173n);
      }
      return 42n;
    },
    slow: (nr, ...rest) => {
      assert.deepEqual(rest, args);
      slowSeen.push(nr as bigint);
      return -(nr as bigint);
    },
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: true,
  });
  assert.ok(dispatch);

  const specials = [220n, 435n, 221n, 281n, 244n, 178n, -1n, 1n << 55n];
  for (const nr of specials) {
    assert.equal(dispatch(nr, ...args), -nr);
  }
  assert.deepEqual(slowSeen, specials);

  slowSeen.length = 0;
  assert.equal(dispatch(63n, ...args), 42n);
  assert.deepEqual(slowSeen, [173n]);

  slowSeen.length = 0;
  call_kernel_entry(k.exports, "i64", () => {
    assert.equal(dispatch!(173n, ...args), -173n);
  });
  assert.deepEqual(slowSeen, [173n]);

  slowSeen.length = 0;
  checkpoint.membership = { id: 1 };
  assert.equal(dispatch(173n, ...args), -173n);
  assert.deepEqual(slowSeen, [173n]);
  checkpoint.membership = null;
  assert.equal(dispatch(173n, ...args), 42n);
});

test("direct wasm64 unwinds JS/Wasm exceptions via try_table and genuine Wasm traps via recover", () => {
  const originalStack = (1n << 52n) + 7n;
  const k = makeKernelExports(1, originalStack);
  const frame = direct_kernel_frame64(k.exports)!;
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  const jump = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), []);
  const jsTrap = new WebAssembly.RuntimeError("js-trap");
  let nextError: unknown = null;

  const dispatch = bind_direct_syscall64({
    kernel: () => {
      k.stack.value = 9000n;
      k.setPhase(0);
      if (nextError) throw nextError;
      k.stack.value = originalStack;
      return 77n;
    },
    slow: () => assert.fail("unexpected slow path"),
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: false,
  })!;

  for (const err of [new Error("boom"), jump, jsTrap]) {
    k.setPhase(1);
    k.stack.value = originalStack;
    nextError = err;
    assert.throws(
      () => dispatch(173n, ...args),
      (caught) => caught === err,
    );
    assert.equal(k.stack.value, originalStack);
    assert.equal(k.getPhase(), 1);
    assert.equal(kernel_entry_active(k.exports), false);
    nextError = null;
    assert.equal(dispatch(173n, ...args), 77n);
  }

  // Genuine Wasm unreachable trap (HALT_USER / HALT_KERNEL) bypasses try_table.
  const haltUser = create_wasm_halt();
  const trapMod = new WebAssembly.Module(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 12, 1, 0x60, 7, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 1,
      0x7e, 3, 2, 1, 0, 7, 11, 1, 7, 115, 121, 115, 99, 97, 108, 108, 0, 0, 10, 5, 1, 3, 0, 0x00,
      0x0b,
    ]),
  );
  const trapSyscall = new WebAssembly.Instance(trapMod).exports.syscall as Syscall;
  const k2 = makeKernelExports(1, originalStack);
  const frame2 = direct_kernel_frame64(k2.exports)!;
  const dispatchTrap = bind_direct_syscall64({
    kernel: trapSyscall,
    slow: () => assert.fail(),
    ...frame2,
    joined: checkpoint.joinedGlobal,
    refreshGettid: false,
  })!;

  k2.setPhase(1);
  k2.contextCalls.length = 0;
  assert.throws(() => dispatchTrap(173n, ...args), WebAssembly.RuntimeError);
  assert.equal(kernel_entry_active(k2.exports), true);
  recover_unwound_kernel_frame(k2.exports, haltUser);
  assert.equal(k2.stack.value, originalStack);
  assert.deepEqual(k2.contextCalls, [2, 1]);
  assert.equal(kernel_entry_active(k2.exports), false);

  k2.setPhase(1);
  k2.contextCalls.length = 0;
  assert.throws(() => dispatchTrap(173n, ...args), WebAssembly.RuntimeError);
  recover_unwound_kernel_frame(k2.exports, HALT_KERNEL);
  assert.equal(k2.stack.value, originalStack);
  assert.deepEqual(k2.contextCalls, [2]);
  assert.equal(kernel_entry_active(k2.exports), false);
});

test("direct wasm64 rejects invalid user_context_v1 query results before invoking kernel", () => {
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, 77n);
  let phaseQuery = -1;
  let kernelCalls = 0;
  const exports = {
    __stack_pointer: stack,
    user_context_v1(mode: number) {
      if (mode === 2) return phaseQuery;
      return 1;
    },
  };
  const frame = direct_kernel_frame64(exports)!;
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  const dispatch = bind_direct_syscall64({
    kernel: () => {
      kernelCalls++;
      return 0n;
    },
    slow: () => assert.fail(),
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: false,
  })!;

  for (phaseQuery of [-1, 2]) {
    assert.throws(() => dispatch(173n, ...args), /invalid user context/);
  }
  assert.equal(kernelCalls, 0);
  phaseQuery = 1;
  assert.equal(dispatch(173n, ...args), 0n);
  assert.equal(kernelCalls, 1);
});

test("bindGetThreadArea publishes TP via Wasm when unsuspended and respects suspend() for i32 and i64", () => {
  for (const width of ["i32", "i64"] as const) {
    const val = (n: number) => (width === "i64" ? BigInt(n) : n);
    let current = val(0x12340);
    const mod = new WebAssembly.Module(
      new Uint8Array([
        0,
        97,
        115,
        109,
        1,
        0,
        0,
        0,
        1,
        5,
        1,
        0x60,
        0,
        1,
        width === "i64" ? 0x7e : 0x7f,
        2,
        7,
        1,
        1,
        101,
        1,
        102,
        0,
        0,
        3,
        2,
        1,
        0,
        7,
        5,
        1,
        1,
        114,
        0,
        1,
        10,
        6,
        1,
        4,
        0,
        0x10,
        0,
        0x0b,
      ]),
    );
    const raw = new WebAssembly.Instance(mod, { e: { f: () => current } }).exports.r as () =>
      | number
      | bigint;
    const poll = user_poll_thread(width, raw);
    const bound = poll.bindGetThreadArea(raw);
    assert.equal(bound(), val(0x12340));
    assert.equal(poll.global.value, val(0x12340));

    current = val(0x56780);
    poll.suspend(() => {
      assert.equal(poll.global.value, val(0));
      assert.equal(bound(), val(0x56780));
      assert.equal(poll.global.value, val(0));
    });
    assert.equal(poll.global.value, val(0x12340));
    assert.equal(bound(), val(0x56780));
    assert.equal(poll.global.value, val(0x56780));
  }
});
