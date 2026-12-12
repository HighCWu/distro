// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { bind_syscall64 } from "../src/syscall-entry.ts";
import { HALT_KERNEL } from "../src/kernel-halt.ts";
import type { Instance } from "../src/wasm.ts";

type Syscall = Instance["exports"]["syscall"];
const args = [-1n, 1n << 60n, -1n << 63n, 0x123456789abcdefn, 0n, 33n] as const;

test("memory64 retains full-width words and delegates both clone ABIs without narrowing numbers", () => {
  const seen: number[] = [];
  const calls: bigint[] = [];
  const expected = -(1n << 60n) + 7n;
  const dispatch = bind_syscall64(
    (nr, ...rest) => {
      assert.deepEqual(rest, args);
      assert.equal(nr, BigInt(seen.at(-1)!));
      return expected;
    },
    (nr, ...rest) => {
      assert.deepEqual(rest, args);
      calls.push(nr as bigint);
      return -95n;
    },
    (nr, invoke) => {
      seen.push(nr);
      invoke();
    },
  );
  for (const nr of [0n, 178n, 244n, 0x7fffffffn]) assert.equal(dispatch(nr, ...args), expected);
  const special = [220n, 435n, -1n, 0x1000000dcn, 0x1000000b2n, 1n << 55n];
  for (const nr of special) assert.equal(dispatch(nr, ...args), -95n);
  assert.deepEqual(seen, [0, 178, 244, 0x7fffffff]);
  assert.deepEqual(calls, special);
});

test("nested syscalls before, inside and after kernel entry cannot overwrite the outer frame", () => {
  const nested: bigint[] = [];
  let dispatch: Syscall;
  const inner = (n: bigint) => assert.equal(dispatch(n, 9n, 8n, 7n, 6n, 5n, 4n), -n);
  dispatch = bind_syscall64(
    (nr, ...rest) => {
      assert.equal(nr, 63n);
      assert.deepEqual(rest, args);
      inner(102n);
      return 0x7fffffffffffffffn;
    },
    (nr, ...rest) => {
      nested.push(nr as bigint);
      assert.deepEqual(rest, [9n, 8n, 7n, 6n, 5n, 4n]);
      return -(nr as bigint);
    },
    (_, invoke) => {
      inner(101n);
      invoke();
      inner(103n);
    },
  );
  assert.equal(dispatch(63n, ...args), 0x7fffffffffffffffn);
  assert.deepEqual(nested, [101n, 102n, 103n]);
});

test("unwinding a checkpoint, kernel call or signal preserves the exception and permits reuse", () => {
  const jump = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), []);
  for (const error of [jump, HALT_KERNEL, new Error("exit")]) {
    for (const stage of ["before", "invoke", "after"]) {
      let armed = true;
      const raise = (where: string) => {
        if (armed && where === stage) throw error;
      };
      const invoke = bind_syscall64(
        () => {
          raise("invoke");
          return -4n;
        },
        () => assert.fail("stale busy flag"),
        (_, call) => {
          raise("before");
          call();
          raise("after");
        },
      );
      assert.throws(
        () => invoke(64n, ...args),
        (caught) => caught === error,
      );
      armed = false;
      assert.equal(invoke(64n, ...args), -4n);
    }
  }
});
