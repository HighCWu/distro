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
import {
  bind_direct_syscall64,
  module_imports_syscall_flags,
  should_use_direct_syscall_flags,
} from "../src/syscall-entry.ts";
import { create_cached_thread_area, user_poll_thread } from "../src/user-poll.ts";
import { WorkerCheckpoint } from "../src/worker-checkpoint.ts";
import { allocate_shared_memory, type Instance } from "../src/wasm.ts";

type Syscall = Instance["exports"]["syscall"];
const args = [-1n, 1n << 60n, -1n << 63n, 0x123456789abcdefn, 0n, 33n] as const;

function makeKernelExports(initialPhase = 1, initialStack = (1n << 52n) + 7n) {
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, initialStack);
  let phase = initialPhase;
  const contextCalls: number[] = [];
  const exports = {
    __stack_pointer: stack,
    user_context(mode: number) {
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

test("direct wasm64 syscall runs with zero user_context calls on the normal path", () => {
  const k = makeKernelExports(1);
  const frame = direct_kernel_frame64(k.exports);
  assert.ok(frame);
  // Only one validation call at bind time.
  assert.deepEqual(k.contextCalls, [2]);
  k.contextCalls.length = 0;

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
  assert.deepEqual(k.contextCalls, []);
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
  assert.deepEqual(k2.contextCalls, [1]);
  assert.equal(kernel_entry_active(k2.exports), false);

  k2.setPhase(1);
  k2.contextCalls.length = 0;
  assert.throws(() => dispatchTrap(173n, ...args), WebAssembly.RuntimeError);
  recover_unwound_kernel_frame(k2.exports, HALT_KERNEL);
  assert.equal(k2.stack.value, originalStack);
  assert.deepEqual(k2.contextCalls, []);
  assert.equal(kernel_entry_active(k2.exports), false);
});

test("direct_kernel_frame64 rejects invalid user_context at bind time", () => {
  const stack = new WebAssembly.Global({ value: "i64", mutable: true }, 77n);
  for (const phaseQuery of [-1, 2]) {
    const exports = {
      __stack_pointer: stack,
      user_context: () => phaseQuery,
    };
    assert.throws(() => direct_kernel_frame64(exports), /invalid user context/);
  }
});

test("WorkerCheckpoint.setHint tracks active membership transitions", () => {
  const cp = new WorkerCheckpoint<{ id: number }>();
  const deltas: number[] = [];
  cp.setHint((d) => deltas.push(d));
  assert.deepEqual(deltas, []);
  cp.membership = { id: 1 };
  cp.membership = { id: 2 };
  cp.membership = null;
  cp.membership = null;
  assert.deepEqual(deltas, [1, -1]);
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

test("direct wasm64 narrow routing dispatches fast0/fast3 and unwinds exceptions cleanly", () => {
  const originalStack = (1n << 52n) + 7n;
  const k = makeKernelExports(1, originalStack);
  const frame = direct_kernel_frame64(k.exports)!;
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  const seen: string[] = [];
  let fastErr: unknown = null;

  const dispatch = bind_direct_syscall64({
    kernel: (nr, ...rest) => {
      assert.deepEqual(rest, args);
      seen.push(`k:${nr}`);
      return 1000n + (nr as bigint);
    },
    kernelFast0: (nr) => {
      seen.push(`f0:${nr}`);
      if (fastErr) {
        k.stack.value = 9999n;
        throw fastErr;
      }
      return 2000n + nr;
    },
    kernelFast3: (nr, a0, a1, a2) => {
      assert.deepEqual([a0, a1, a2], args.slice(0, 3));
      seen.push(`f3:${nr}`);
      if (fastErr) {
        k.stack.value = 8888n;
        throw fastErr;
      }
      return 3000n + nr;
    },
    slow: (nr) => {
      seen.push(`s:${nr}`);
      return -(nr as bigint);
    },
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: true,
  })!;

  assert.equal(dispatch(173n, ...args), 2173n);
  assert.equal(dispatch(172n, ...args), 2172n);
  assert.equal(dispatch(178n, ...args), -178n); // refreshGettid routes gettid to slow
  assert.equal(dispatch(63n, ...args), 3063n);
  assert.equal(dispatch(64n, ...args), 3064n);
  assert.equal(dispatch(113n, ...args), 3113n);
  assert.equal(dispatch(20n, ...args), 1020n);
  assert.deepEqual(seen, ["f0:173", "f0:172", "s:178", "f3:63", "f3:64", "f3:113", "k:20"]);

  const boom = new Error("narrow-boom");
  fastErr = boom;
  for (const nr of [173n, 63n]) {
    k.setPhase(1);
    k.stack.value = originalStack;
    assert.throws(
      () => dispatch(nr, ...args),
      (e) => e === boom,
    );
    assert.equal(k.stack.value, originalStack);
    assert.equal(frame.stage.value, 0);
    assert.equal(k.getPhase(), 1);
  }
});

test("create_cached_thread_area caches steady-state reads and refreshes after invalidate", () => {
  for (const width of ["i32", "i64"] as const) {
    let rawCalls = 0;
    let current = width === "i64" ? 0x1000n : 0x1000;
    const cache = create_cached_thread_area(width, () => {
      rawCalls++;
      return current;
    });
    assert.equal(cache.get(), current);
    assert.equal(cache.get(), current);
    assert.equal(rawCalls, 1);
    current = width === "i64" ? 0x2000n : 0x2000;
    assert.equal(cache.get(), width === "i64" ? 0x1000n : 0x1000);
    assert.equal(rawCalls, 1);
    cache.invalidate();
    assert.equal(cache.get(), current);
    assert.equal(cache.get(), current);
    assert.equal(rawCalls, 2);
  }
});

test("direct wasm64 vDSO clock_gettime writes userMemory directly and falls back safely", () => {
  const originalStack = (1n << 52n) + 7n;
  const k = makeKernelExports(1, originalStack);
  const frame = direct_kernel_frame64(k.exports)!;
  const checkpoint = new WorkerCheckpoint<{ id: number }>();
  const { memory } = allocate_shared_memory(1, 3, undefined, "i64");
  const view = new DataView(memory.buffer);
  let monoNs = 123_456_789_012n;
  let vdsoCalls = 0;
  let fast3Calls = 0;
  let vdsoErr: unknown = null;

  const dispatch = bind_direct_syscall64({
    kernel: () => assert.fail("unexpected generic kernel"),
    kernelFast0: () => assert.fail("unexpected fast0"),
    kernelFast3: (nr, clkid) => {
      fast3Calls++;
      return nr + clkid;
    },
    vdsoClockMonoNs: () => {
      vdsoCalls++;
      if (vdsoErr) {
        k.stack.value = 7777n;
        throw vdsoErr;
      }
      return monoNs;
    },
    userMemory: memory,
    slow: () => assert.fail("unexpected slow"),
    ...frame,
    joined: checkpoint.joinedGlobal,
    refreshGettid: false,
  })!;

  const tp = 4096n;
  assert.equal(dispatch(113n, 1n, tp, 0n, 0n, 0n, 0n), 0n);
  assert.equal(vdsoCalls, 1);
  assert.equal(fast3Calls, 0);
  assert.equal(view.getBigInt64(Number(tp), true), 123n);
  assert.equal(view.getBigInt64(Number(tp) + 8, true), 456_789_012n);

  // Fallback when vdsoClockMonoNs returns -1n
  monoNs = -1n;
  assert.equal(dispatch(113n, 1n, tp, 0n, 0n, 0n, 0n), 114n);
  assert.equal(vdsoCalls, 2);
  assert.equal(fast3Calls, 1);

  // Fallback when clkid != CLOCK_MONOTONIC, tp == 0n, or tp out of bounds
  monoNs = 5_000_000_001n;
  assert.equal(dispatch(113n, 0n, tp, 0n, 0n, 0n, 0n), 113n);
  assert.equal(dispatch(113n, 1n, 0n, 0n, 0n, 0n, 0n), 114n);
  assert.equal(dispatch(113n, 1n, 65536n - 8n, 0n, 0n, 0n, 0n), 114n);
  assert.equal(vdsoCalls, 2);
  assert.equal(fast3Calls, 4);

  // Exception unwind restores stack & stage
  vdsoErr = new Error("vdso-boom");
  k.setPhase(1);
  k.stack.value = originalStack;
  assert.throws(
    () => dispatch(113n, 1n, tp, 0n, 0n, 0n, 0n),
    (e) => e === vdsoErr,
  );
  assert.equal(k.stack.value, originalStack);
  assert.equal(frame.stage.value, 0);
  assert.equal(k.getPhase(), 1);
});

function buildMinimalSyscallImportModule(importName: string): WebAssembly.Module {
  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const pushSection = (id: number, body: number[]) => {
    bytes.push(id, body.length, ...body);
  };
  const nameBytes = (s: string) => {
    const encoded = Array.from(new TextEncoder().encode(s));
    return [encoded.length, ...encoded];
  };
  // Type 0: (i64 x 7) -> i64
  pushSection(1, [1, 0x60, 7, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 1, 0x7e]);
  // Import 0: ("linux", importName, func 0)
  pushSection(2, [1, ...nameBytes("linux"), ...nameBytes(importName), 0x00, 0x00]);
  return new WebAssembly.Module(new Uint8Array(bytes));
}

test("module_imports_syscall_flags distinguishes standard linux.syscall from linux.syscall_flags", () => {
  const stdMod = buildMinimalSyscallImportModule("syscall");
  const v2Mod = buildMinimalSyscallImportModule("syscall_flags");
  assert.equal(module_imports_syscall_flags(stdMod), false);
  assert.equal(module_imports_syscall_flags(v2Mod), true);
});

test("should_use_direct_syscall_flags routes standard linux.syscall when syscall_flags is absent", () => {
  assert.equal(should_use_direct_syscall_flags("callback-v1", false, false), false);
  assert.equal(should_use_direct_syscall_flags("flags-v2", false, false), false);
  assert.equal(should_use_direct_syscall_flags("callback-v1", true, false), false);
  assert.equal(should_use_direct_syscall_flags("flags-v2", true, false), false);

  assert.equal(should_use_direct_syscall_flags("callback-v1", false, true), true);
  assert.equal(should_use_direct_syscall_flags("flags-v2", false, true), false);

  assert.equal(should_use_direct_syscall_flags("callback-v1", true, true), false);
  assert.equal(should_use_direct_syscall_flags("flags-v2", true, true), true);
});
