// SPDX-License-Identifier: MIT
import type { Imports, WasmAddressType } from "./wasm.ts";

type Access = Pick<Imports["user"], "read" | "write" | "write_zeroes"> &
  Pick<Imports["user_signal_v1"], "stack_pointer">;

// The kernel imports these four functions before the first user image exists.
// A private, fixed-size table keeps the imports stable across exec. Only the
// worker can bind the implementations. Neither memory is exported to the other.
const names = ["read", "write", "write_zeroes", "stack_pointer"] as const;
const arity = [3, 3, 2, 1] as const;
const indices = names.map((_, i) => i);
const leb = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) | 128, ...leb(Math.floor(n / 128))];
const sleb = (n: number): number[] => {
  const bytes: number[] = [];
  let v = n;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
    bytes.push(done ? byte : byte | 0x80);
    if (done) return bytes;
  }
};
const string = (s: string) => [s.length, ...new TextEncoder().encode(s)];
const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
const local = (i: number) => [0x20, i];
const args = (i: number) => indices.slice(0, arity[i]).flatMap(local);
const v128Zero = [0xfd, 0x0c, ...Array(16).fill(0)];
const memarg = (mem: number, align: number, off = 0) =>
  mem === 0 ? [align, ...leb(off)] : [align | 0x40, mem, ...leb(off)];

function build(width: WasmAddressType, relay: boolean, simd = false) {
  const wide = width === "i64";
  const word = wide ? 0x7e : 0x7f;
  const wordConst = (n: number) => [wide ? 0x42 : 0x41, ...sleb(n)];
  const wordAdd = wide ? 0x7c : 0x6a;
  const wordSub = wide ? 0x7d : 0x6b;
  const wordEq = wide ? 0x51 : 0x46;
  const wordEqz = wide ? 0x50 : 0x45;
  const wordLtU = wide ? 0x54 : 0x49;
  const wordLeU = wide ? 0x58 : 0x4d;
  const wordGeU = wide ? 0x5a : 0x4f;
  // Match the supported shared memory limits. A larger image on a future
  // engine keeps its JS accessors if it cannot link these imports.
  const memory = [2, wide ? 7 : 3, 0, ...leb(wide ? 262144 : 65536)];
  const imports = names.flatMap((name, i) => [...string("slow"), ...string(name), 0, i]);
  if (!relay)
    imports.push(
      ...string("env"),
      ...string("kernel"),
      ...memory,
      ...string("env"),
      ...string("user"),
      ...memory,
      ...string("env"),
      ...string("sp"),
      3,
      word,
      1,
    );

  // Compute byte limits in i64, including the 4 GiB end of a full memory32.
  // Use unsigned comparisons without ever adding two unchecked words.
  const extend = wide ? [] : [0xad]; // i64.extend_i32_u
  const bytes = (mem: number) => [0x3f, mem, ...extend, 0x42, 16, 0x86];
  const range = (sizeLocal: number, ptr: number, length: number[]) => [
    ...length,
    ...local(sizeLocal),
    0x58, // length <= size
    ...local(ptr),
    ...extend,
    ...local(sizeLocal),
    ...length,
    0x7d,
    0x58, // ptr <= size - length
    0x71, // i32.and
  ];
  const sp = [0x23, 0]; // global.get
  const body = (i: number) => {
    if (relay) return [...args(i), 0x41, i, 0x11, i, 0]; // call_indirect
    const check: number[] = [];
    const action: number[] = [];
    const nArgs = arity[i]!;
    if (names[i] === "stack_pointer") {
      const kSize = nArgs;
      const uSize = nArgs + 1;
      check.push(
        ...bytes(0),
        0x21,
        kSize,
        ...bytes(1),
        0x21,
        uSize,
        ...sp,
        ...extend,
        ...local(uSize),
        0x58,
        ...range(kSize, 0, [0x42, wide ? 8 : 4]),
        0x71,
      );
      action.push(...local(0), ...sp, wide ? 0x37 : 0x36, 0, 0); // unaligned store
    } else {
      const read = names[i] === "read";
      const clear = names[i] === "write_zeroes";
      const user = read ? 1 : 0;
      const length = [...local(clear ? 1 : 2), ...extend];
      const uSize = nArgs;
      check.push(
        ...bytes(1),
        0x21,
        uSize,
        ...local(user),
        wide ? 0x50 : 0x45,
        0x45, // user != NULL
        ...range(uSize, user, length),
        0x71,
      );
      const inlineTransfer = (
        dstMem: number,
        srcMem: number | null,
        dstLocal: number,
        srcLocal: number,
        lenLocal: number,
        bulk: number[],
      ) => {
        if (!simd) return bulk;
        const copy16 = (off: number) =>
          srcMem === null
            ? [...local(dstLocal), ...v128Zero, 0xfd, 0x0b, ...memarg(dstMem, 0, off)]
            : [
                ...local(dstLocal),
                ...local(srcLocal),
                0xfd,
                0x00,
                ...memarg(srcMem, 0, off),
                0xfd,
                0x0b,
                ...memarg(dstMem, 0, off),
              ];
        const copyTyped = (loadOp: number, storeOp: number, zeroConst: number[], off: number) =>
          srcMem === null
            ? [...local(dstLocal), ...zeroConst, storeOp, ...memarg(dstMem, 0, off)]
            : [
                ...local(dstLocal),
                ...local(srcLocal),
                loadOp,
                ...memarg(srcMem, 0, off),
                storeOp,
                ...memarg(dstMem, 0, off),
              ];
        const advance = (n: number) => [
          ...local(dstLocal),
          ...wordConst(n),
          wordAdd,
          0x21,
          dstLocal,
          ...(srcMem === null
            ? []
            : [...local(srcLocal), ...wordConst(n), wordAdd, 0x21, srcLocal]),
          ...local(lenLocal),
          ...wordConst(n),
          wordSub,
          0x21,
          lenLocal,
        ];
        return [
          ...local(lenLocal),
          ...wordConst(128),
          wordLeU,
          0x04,
          0x40,
          // Straight-line 64B / 128B v128 fast path with early return
          ...local(lenLocal),
          ...wordConst(64),
          wordGeU,
          0x04,
          0x40,
          ...copy16(0),
          ...copy16(16),
          ...copy16(32),
          ...copy16(48),
          ...local(lenLocal),
          ...wordConst(64),
          wordEq,
          0x04,
          0x40,
          0x41,
          0,
          0x0f,
          0x0b,
          ...advance(64),
          ...local(lenLocal),
          ...wordConst(64),
          wordGeU,
          0x04,
          0x40,
          ...copy16(0),
          ...copy16(16),
          ...copy16(32),
          ...copy16(48),
          ...local(lenLocal),
          ...wordConst(64),
          wordEq,
          0x04,
          0x40,
          0x41,
          0,
          0x0f,
          0x0b,
          ...advance(64),
          0x0b,
          0x0b,
          // 16B v128 loop
          0x02,
          0x40,
          0x03,
          0x40,
          ...local(lenLocal),
          ...wordConst(16),
          wordLtU,
          0x0d,
          1,
          ...copy16(0),
          ...advance(16),
          0x0c,
          0,
          0x0b,
          0x0b,
          // Scalar tail (< 16B)
          ...local(lenLocal),
          wordEqz,
          0x04,
          0x40,
          0x05,
          ...local(lenLocal),
          ...wordConst(8),
          wordGeU,
          0x04,
          0x40,
          ...copyTyped(0x29, 0x37, [0x42, 0], 0),
          ...advance(8),
          0x0b,
          ...local(lenLocal),
          ...wordConst(4),
          wordGeU,
          0x04,
          0x40,
          ...copyTyped(0x28, 0x36, [0x41, 0], 0),
          ...advance(4),
          0x0b,
          ...local(lenLocal),
          ...wordConst(2),
          wordGeU,
          0x04,
          0x40,
          ...copyTyped(0x2f, 0x3b, [0x41, 0], 0),
          ...advance(2),
          0x0b,
          ...local(lenLocal),
          ...wordConst(1),
          wordGeU,
          0x04,
          0x40,
          ...copyTyped(0x2d, 0x3a, [0x41, 0], 0),
          0x0b,
          0x0b,
          0x05,
          ...bulk,
          0x0b,
        ];
      };
      if (clear) {
        action.push(
          ...inlineTransfer(1, null, 0, 0, 1, [...local(0), 0x41, 0, ...local(1), 0xfc, 11, 1]),
        );
      } else {
        const kSize = nArgs + 1;
        check.push(...bytes(0), 0x21, kSize, ...range(kSize, 1 - user, length), 0x71);
        action.push(
          ...inlineTransfer(1 - user, user, 0, 1, 2, [...args(i), 0xfc, 10, 1 - user, user]),
        );
      }
    }
    // Leave partial transfers, NULL, invalid ranges and errno selection to
    // the original imports. No bytes have been touched on the slow path.
    return [...check, 0x04, 0x7f, ...action, 0x41, 0, 0x05, ...args(i), 0x10, i, 0x0b];
  };
  const code = indices.flatMap((i) => {
    const locals = relay ? [0] : names[i] === "write_zeroes" ? [1, 1, 0x7e] : [1, 2, 0x7e];
    const fn = [...locals, ...body(i), 0x0b];
    return [...leb(fn.length), ...fn];
  });
  const count = names.length;
  const exports = names.flatMap((name, i) => [...string(name), 0, count + i]);
  if (relay) exports.push(...string("targets"), 1, 0);
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [count, ...arity.flatMap((n) => [0x60, n, ...Array(n).fill(word), 1, 0x7f])]),
      ...section(2, [relay ? count : count + 3, ...imports]),
      ...section(3, [count, ...indices]),
      ...(relay ? section(4, [1, 0x70, 1, count, count]) : []),
      ...section(7, [relay ? count + 1 : count, ...exports]),
      ...(relay ? section(9, [1, 0, 0x41, 0, 0x0b, count, ...indices]) : []),
      ...section(10, [count, ...code]),
    ]),
  );
}

type Modules = { relay: WebAssembly.Module; access: WebAssembly.Module };
const modules = new Map<WasmAddressType, Modules | null>();

export function create_user_access(
  kernel: WebAssembly.Memory,
  width: WasmAddressType,
  slow: Access,
) {
  let pair = modules.get(width);
  if (pair === undefined) {
    try {
      const relay = build(width, true);
      let access: WebAssembly.Module;
      try {
        access = build(width, false, true);
      } catch (e) {
        if (!(e instanceof WebAssembly.CompileError)) throw e;
        access = build(width, false, false);
      }
      pair = { relay, access };
    } catch (e) {
      if (!(e instanceof WebAssembly.CompileError)) throw e;
      pair = null; // e.g. a runtime without multi-memory
    }
    modules.set(width, pair);
  }
  if (!pair) return { imports: slow, reset() {}, bind: () => false };
  const relay = new WebAssembly.Instance(pair.relay, { slow }).exports;
  const targets = relay.targets as WebAssembly.Table;
  const defaults = indices.map((i) => targets.get(i));
  const reset = () => defaults.forEach((fn, i) => targets.set(i, fn));
  const { access } = pair;
  return {
    imports: relay as unknown as Access,
    reset,
    bind(user: WebAssembly.Memory, sp: WebAssembly.ExportValue | undefined) {
      reset();
      if (!(sp instanceof WebAssembly.Global)) return false;
      let leaf;
      try {
        leaf = new WebAssembly.Instance(access, { slow, env: { kernel, user, sp } });
      } catch (e) {
        if (!(e instanceof WebAssembly.LinkError)) throw e;
        return false; // absent/incompatible stack export or memory descriptor
      }
      names.forEach((name, i) => targets.set(i, leaf.exports[name]));
      return true;
    },
  };
}
