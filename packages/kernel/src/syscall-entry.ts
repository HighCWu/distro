// SPDX-License-Identifier: MIT
import { HALT_KERNEL } from "./kernel-halt.ts";
import type { Instance } from "./wasm.ts";

type Syscall = Instance["exports"]["syscall"];
let module64: WebAssembly.Module | undefined;
let directModule64: WebAssembly.Module | null | undefined;
let directNarrowModule64: WebAssembly.Module | null | undefined;

const leb = (n: number): number[] => (n < 128 ? [n] : [(n & 0x7f) | 0x80, ...leb(n >>> 7)]);

const i64Const = (n: number): number[] => {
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

// Both sides of a wasm64 syscall already speak (i64 x 7) -> i64. Pass just
// the syscall number to the JS entry guard. The arguments and return value
// stay in private globals of this particular import, never in user memory.
function compile_entry() {
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, bytes: number[]) => {
    if (bytes.length >= 128) throw new Error("syscall section needs a longer size encoding");
    return [id, bytes.length, ...bytes];
  };
  const name = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const registers = [0, 1, 2, 3, 4, 5, 6];
  const signature = [0x60, 7, ...registers.map(() => 0x7e), 1, 0x7e];
  const imports = ["kernel", "slow", "guard"].flatMap((key, i) => [
    ...name("e"),
    ...name(key),
    0,
    i === 2 ? 1 : 0,
  ]);
  const busy = [0x7f, 1, 0x41, 0, 0x0b]; // global 0: mutable i32
  const words = Array.from({ length: 8 }, () => [0x7e, 1, 0x42, 0, 0x0b]).flat();
  const exports = [...name("busy"), 3, 0, ...name("invoke"), 0, 3, ...name("call"), 0, 4];

  const invoke = [
    0,
    ...registers.flatMap((i) => [0x23, i + 1]), // global.get arguments
    0x10,
    0,
    0x24,
    8,
    0x0b, // call kernel, global.set result
  ];
  // The existing JS adapter owns clone (220), clone3 (435), unusual
  // numbers and nested calls. Never let a nested entry overwrite the live
  // registers, including re-entry during the pre- and post-call checkpoints.
  const slow = [
    0x23,
    0, // busy
    0x20,
    0,
    0x42,
    0xdc,
    1,
    0x51,
    0x72, // || nr == 220
    0x20,
    0,
    0x42,
    0xb3,
    3,
    0x51,
    0x72, // || nr == 435
    0x20,
    0,
    0x42,
    0xff,
    0xff,
    0xff,
    0xff,
    7,
    0x56,
    0x72, // || nr > INT_MAX (unsigned)
    0x04,
    0x40,
    ...registers.flatMap((i) => [0x20, i]),
    0x10,
    1,
    0x0f,
    0x0b, // return slow(all original words)
  ];
  const call = [
    0,
    ...slow,
    0x41,
    1,
    0x24,
    0, // busy = 1
    ...registers.flatMap((i) => [0x20, i, 0x24, i + 1]),
    0x20,
    0,
    0xa7,
    0x10,
    2, // guard(i32.wrap_i64(nr))
    0x41,
    0,
    0x24,
    0,
    0x23,
    8,
    0x0b, // busy = 0, return result
  ];
  return new WebAssembly.Module(
    new Uint8Array([
      ...header,
      ...section(1, [3, ...signature, 0x60, 1, 0x7f, 0, 0x60, 0, 0]),
      ...section(2, [3, ...imports]),
      ...section(3, [2, 2, 0]),
      ...section(6, [9, ...busy, ...words]),
      ...section(7, [3, ...exports]),
      ...section(10, [2, invoke.length, ...invoke, call.length, ...call]),
    ]),
  );
}

export function bind_syscall64(
  kernel: Syscall,
  slow: Syscall,
  enter: (nr: number, invoke: () => void) => void,
  protect?: (invoke: () => void) => () => void,
): Syscall {
  const guard = (nr: number) => {
    try {
      enter(nr, invoke);
    } catch (error) {
      // A signal jump or engine trap bypasses the normal Wasm epilogue.
      // Clear only our private state and propagate the original exception.
      busy.value = 0;
      throw error;
    }
  };
  const bridge = new WebAssembly.Instance((module64 ??= compile_entry()), {
    e: { kernel, slow, guard },
  });
  const busy = bridge.exports.busy as WebAssembly.Global;
  const raw = bridge.exports.invoke as () => void;
  const invoke = protect ? protect(raw) : raw;
  return bridge.exports.call as Syscall;
}

export type DirectSyscall64Options = {
  kernel: Syscall;
  kernelFast0?: (nr: bigint) => bigint;
  kernelFast3?: (nr: bigint, arg0: bigint, arg1: bigint, arg2: bigint) => bigint;
  slow: Syscall;
  stack: WebAssembly.Global;
  restore: (phase: number) => number;
  depth: WebAssembly.Global;
  stage: WebAssembly.Global;
  saved: WebAssembly.Global;
  joined: WebAssembly.Global;
  refreshGettid: boolean;
};

function compile_direct_entry(narrow: boolean): WebAssembly.Module {
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
  const name = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const registers = [0, 1, 2, 3, 4, 5, 6];
  const sig7 = [0x60, 7, ...registers.map(() => 0x7e), 1, 0x7e];
  const sig0 = [0x60, 0, 0];
  const sigFast0 = [0x60, 1, 0x7e, 1, 0x7e];
  const sigFast3 = [0x60, 4, 0x7e, 0x7e, 0x7e, 0x7e, 1, 0x7e];

  const funcImport = (key: string, typeIdx: number) => [...name("e"), ...name(key), 0, typeIdx];
  const globalImport = (key: string, valType: number, mut: number) => [
    ...name("e"),
    ...name(key),
    3,
    valType,
    mut,
  ];
  const imports = [
    ...funcImport("kernel", 0),
    ...funcImport("slow", 0),
    ...funcImport("on_unwind", 1),
    ...(narrow ? [...funcImport("kernel_fast0", 2), ...funcImport("kernel_fast3", 3)] : []),
    ...globalImport("stack", 0x7e, 1),
    ...globalImport("depth", 0x7f, 1),
    ...globalImport("stage", 0x7f, 1),
    ...globalImport("saved", 0x7e, 1),
    ...globalImport("joined", 0x7f, 1),
    ...globalImport("refresh_gettid", 0x7f, 0),
  ];

  const rethrowIndex = narrow ? 5 : 3;
  const exnGlobal = [0x69, 1, 0xd0, 0x69, 0x0b]; // (mut exnref) = ref.null exn
  const exports = [...name("rethrow"), 0, rethrowIndex, ...name("call"), 0, rethrowIndex + 1];

  const rethrowCode = [
    1,
    1,
    0x69, // 1 local exnref
    0x23,
    6, // global.get $exn
    0x21,
    0, // local.set 0
    0xd0,
    0x69, // ref.null exn
    0x24,
    6, // global.set $exn
    0x20,
    0, // local.get 0
    0x0a, // throw_ref
    0x0b,
  ];

  const nrEq = (n: number) => [0x20, 0, 0x42, ...i64Const(n), 0x51];
  const slowReturn = [
    ...registers.flatMap((i) => [0x20, i]),
    0x10,
    1, // call $slow
    0x0f, // return
  ];
  const slowGuard = [
    0x23,
    1, // global.get $depth
    0x23,
    2,
    0x72, // | global.get $stage
    0x23,
    4,
    0x72, // | global.get $joined
    0x04,
    0x40, // if
    ...slowReturn,
    0x0b, // end
    0x20,
    0,
    0x42,
    ...i64Const(178),
    0x5a, // nr >= 178 (unsigned)
    0x04,
    0x40, // if
    0x20,
    0,
    0x42,
    0xff,
    0xff,
    0xff,
    0xff,
    7,
    0x56, // nr > INT_MAX (unsigned)
    ...nrEq(220),
    0x72, // | nr == clone
    ...nrEq(435),
    0x72, // | nr == clone3
    ...nrEq(221),
    0x72, // | nr == execve
    ...nrEq(281),
    0x72, // | nr == execveat
    ...nrEq(244),
    0x72, // | nr == set_thread_area
    ...nrEq(178),
    0x23,
    5,
    0x71,
    0x72, // | (nr == gettid & refresh_gettid)
    0x04,
    0x40, // if
    ...slowReturn,
    0x0b, // end
    0x0b, // end
  ];

  const dispatchKernel = narrow
    ? [
        ...nrEq(173),
        ...nrEq(172),
        0x72,
        ...nrEq(178),
        0x72,
        0x04,
        0x7e, // if (result i64) getppid / getpid / gettid
        0x20,
        0,
        0x10,
        3, // call $kernel_fast0
        0x05,
        ...nrEq(63),
        ...nrEq(64),
        0x72,
        ...nrEq(113),
        0x72,
        0x04,
        0x7e, // if (result i64) read / write / clock_gettime
        0x20,
        0,
        0x20,
        1,
        0x20,
        2,
        0x20,
        3,
        0x10,
        4, // call $kernel_fast3
        0x05,
        ...registers.flatMap((i) => [0x20, i]),
        0x10,
        0, // call $kernel
        0x0b,
        0x0b,
      ]
    : [...registers.flatMap((i) => [0x20, i]), 0x10, 0];

  const callCode = [
    1,
    1,
    0x7e, // local 7 = res(i64)
    ...slowGuard,
    0x23,
    0,
    0x24,
    3, // saved = stack
    0x41,
    1,
    0x24,
    2, // stage = 1
    0x02,
    0x69, // block (result exnref)
    0x1f,
    0x40,
    1,
    0x03,
    0, // try_table () (catch_all_ref 0)
    ...dispatchKernel,
    0x21,
    7, // res = result
    0x41,
    0,
    0x24,
    2, // stage = 0
    0x20,
    7,
    0x0f, // return res
    0x0b, // end try_table
    0x00, // unreachable
    0x0b, // end block
    0x24,
    6, // global.set $exn
    0x10,
    2, // call $on_unwind
    0x00, // unreachable
    0x0b, // end func
  ];

  return new WebAssembly.Module(
    new Uint8Array([
      ...header,
      ...section(
        1,
        narrow ? [4, ...sig7, ...sig0, ...sigFast0, ...sigFast3] : [2, ...sig7, ...sig0],
      ),
      ...section(2, [narrow ? 11 : 9, ...imports]),
      ...section(3, [2, 1, 0]),
      ...section(6, [1, ...exnGlobal]),
      ...section(7, [2, ...exports]),
      ...section(10, [
        2,
        ...leb(rethrowCode.length),
        ...rethrowCode,
        ...leb(callCode.length),
        ...callCode,
      ]),
    ]),
  );
}

/** Direct Wasm->Wasm wasm64 syscall fast path using standard Wasm EH try_table.
 * Returns null if the engine does not support try_table / exnref. */
export function bind_direct_syscall64(options: DirectSyscall64Options): Syscall | null {
  const {
    kernel,
    kernelFast0,
    kernelFast3,
    slow,
    stack,
    restore,
    depth,
    stage,
    saved,
    joined,
    refreshGettid,
  } = options;
  const narrow = Boolean(kernelFast0 && kernelFast3);
  let module = narrow ? directNarrowModule64 : directModule64;
  if (module === undefined) {
    try {
      module = compile_direct_entry(narrow);
    } catch (error) {
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      module = null;
    }
    if (narrow) directNarrowModule64 = module;
    else directModule64 = module;
  }
  if (!module) return null;

  let rethrow: () => never;
  const on_unwind = () => {
    try {
      rethrow();
    } catch (error) {
      const currentStage = stage.value as number;
      if (currentStage !== 0) stack.value = saved.value;
      stage.value = 0;
      if (currentStage === 1 && error !== HALT_KERNEL) {
        try {
          restore(1);
        } catch (failure) {
          stack.value = saved.value;
          throw failure;
        }
      }
      throw error;
    }
  };
  const bridge = new WebAssembly.Instance(module, {
    e: {
      kernel,
      ...(narrow ? { kernel_fast0: kernelFast0, kernel_fast3: kernelFast3 } : {}),
      slow,
      on_unwind,
      stack,
      depth,
      stage,
      saved,
      joined,
      refresh_gettid: new WebAssembly.Global(
        { value: "i32", mutable: false },
        refreshGettid ? 1 : 0,
      ),
    },
  });
  rethrow = bridge.exports.rethrow as () => never;
  return bridge.exports.call as Syscall;
}
