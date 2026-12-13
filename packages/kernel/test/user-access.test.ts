// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { create_user_access } from "../src/user-access.ts";
import { clear_user_memory, read_user_memory, write_user_memory } from "../src/user-memory.ts";
import { create_signal_stack_writer } from "../src/signal-stack.ts";
import { allocate_shared_memory } from "../src/wasm.ts";
import { grown_memory } from "./fixtures/grown-memory.ts";

for (const width of ["i32", "i64"] as const) {
  const w = (n: number) => (width === "i32" ? n : BigInt(n));
  const memory = () => allocate_shared_memory(1, 3, undefined, width).memory;
  const stack = (n: number) => new WebAssembly.Global({ value: width, mutable: true }, w(n));

  test(width + " user access follows the live stack and memory across growth and exec", () => {
    const k = grown_memory(width);
    const u = grown_memory(width);
    const sp = stack(131072);
    const kernel = new Uint8Array(k.live());
    const user = new Uint8Array(u.live());
    const access = create_user_access(k.memory, width, {
      read: () => 11,
      write: () => 12,
      write_zeroes: () => 13,
      stack_pointer: () => -95,
    });
    const { read, write, write_zeroes, stack_pointer } = access.imports;
    assert.equal(read(w(0), w(1), w(1)), 11);
    assert.equal(access.bind(u.memory, sp), true);
    user.set([7, 8, 9], 131069);
    assert.equal(read(w(65537), w(131069), w(3)), 0);
    assert.deepEqual([...kernel.slice(65537, 65540)], [7, 8, 9]);
    assert.equal(write(w(3), w(65537), w(3)), 0);
    assert.equal(write_zeroes(w(4), w(1)), 0);
    assert.deepEqual([...user.slice(3, 6)], [7, 0, 9]);
    const stored = () => {
      const view = new DataView(k.live());
      return width === "i64" ? view.getBigUint64(65545, true) : view.getUint32(65545, true);
    };
    assert.equal(stack_pointer(w(65545)), 0);
    assert.equal(stored(), w(131072));
    sp.value = w(37);
    assert.equal(stack_pointer(w(65545)), 0);
    assert.equal(stored(), w(37));
    assert.deepEqual([k.calls, u.calls], [[], []]);
    access.reset();
    assert.equal(write(w(3), w(0), w(3)), 12);
    assert.equal(stack_pointer(w(65545)), -95);
    const next = memory();
    assert.equal(access.bind(next, stack(29)), true);
    assert.equal(write(w(3), w(65537), w(3)), 0);
    assert.deepEqual([...new Uint8Array(next.buffer, 3, 3)], [7, 8, 9]);
    assert.deepEqual([...user.slice(3, 6)], [7, 0, 9]);
    assert.equal(stack_pointer(w(65545)), 0);
    assert.equal(stored(), w(29));
    assert.equal(access.bind(u.memory, new WebAssembly.Global({ value: width }, w(2))), false);
    assert.equal(write_zeroes(w(3), w(3)), 13);
    assert.equal(new Uint8Array(next.buffer)[3], 7);
  });

  test(width + " user access preserves partial transfers, NULL and unrepresentable offsets", () => {
    const k = memory(),
      u = memory(),
      sp = stack(65537);
    const store = create_signal_stack_writer(k, width);
    const access = create_user_access(k, width, {
      read: (to, from, n) => read_user_memory(k, to, u, from, n),
      write: (to, from, n) => write_user_memory(u, to, k, from, n),
      write_zeroes: (to, n) => clear_user_memory(u, to, n),
      stack_pointer: (to) => store({ __stack_pointer: sp }, u, width, to),
    });
    assert.equal(access.bind(u, sp), true);
    const { read, write, write_zeroes, stack_pointer } = access.imports;
    const kernel = new Uint8Array(k.buffer),
      user = new Uint8Array(u.buffer);
    kernel.set([7, 8, 9, 10]);
    user.fill(19);
    assert.equal(write(w(65534), w(0), w(4)), 2);
    assert.deepEqual([...user.slice(-2)], [7, 8]);
    assert.equal(read(w(4), w(65534), w(4)), 2);
    assert.deepEqual([...kernel.slice(4, 8)], [7, 8, 0, 0]);
    assert.equal(write_zeroes(w(65535), w(2)), 1);
    assert.deepEqual([...user.slice(-2)], [7, 0]);
    assert.equal(write(w(1), w(65535), w(2)), 2);
    assert.equal(write_zeroes(w(0), w(1)), 1);
    assert.equal(write(w(0), w(0), w(1)), 1);
    assert.equal(read(w(0), w(0), w(0)), 0);
    assert.equal(read(w(0), w(-1), w(2)), 2);
    assert.equal(write(w(-1), w(0), w(2)), 2);
    assert.equal(write_zeroes(w(-1), w(2)), 2);
    assert.equal(stack_pointer(w(0)), -95);
    sp.value = w(42);
    assert.equal(stack_pointer(w(65535)), -14);
    assert.deepEqual([...kernel.slice(0, 4)], [7, 8, 9, 10]);
    assert.deepEqual([...user.slice(0, 3)], [19, 19, 19]);
  });

  test(
    width + " user access inline SIMD and scalar transfers preserve exact bytes and guards",
    () => {
      const k = memory();
      const u = memory();
      const sp = stack(65536);
      const access = create_user_access(k, width, {
        read: () => assert.fail("unexpected slow read"),
        write: () => assert.fail("unexpected slow write"),
        write_zeroes: () => assert.fail("unexpected slow write_zeroes"),
        stack_pointer: () => assert.fail("unexpected slow stack_pointer"),
      });
      assert.equal(access.bind(u, sp), true);
      const { read, write, write_zeroes } = access.imports;
      const kernel = new Uint8Array(k.buffer);
      const user = new Uint8Array(u.buffer);
      const lengths = [0, 1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 31, 32, 63, 64, 65, 127, 128, 129, 256];
      const kBase = 1025; // intentionally unaligned
      const uBase = 2051; // intentionally unaligned

      for (const len of lengths) {
        kernel.fill(0xa5);
        user.fill(0x5a);
        const expected = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len + 1) & 0xff || 1);
        user.set(expected, uBase);
        assert.equal(read(w(kBase), w(uBase), w(len)), 0);
        assert.deepEqual([...kernel.slice(kBase, kBase + len)], [...expected]);
        assert.equal(kernel[kBase - 1], 0xa5);
        assert.equal(kernel[kBase + len], 0xa5);

        user.fill(0x5a);
        assert.equal(write(w(uBase), w(kBase), w(len)), 0);
        assert.deepEqual([...user.slice(uBase, uBase + len)], [...expected]);
        assert.equal(user[uBase - 1], 0x5a);
        assert.equal(user[uBase + len], 0x5a);

        assert.equal(write_zeroes(w(uBase), w(len)), 0);
        assert.deepEqual([...user.slice(uBase, uBase + len)], Array(len).fill(0));
        assert.equal(user[uBase - 1], 0x5a);
        assert.equal(user[uBase + len], 0x5a);
      }
    },
  );
}
