// SPDX-License-Identifier: MIT
import type { Instance } from "./wasm.ts";

type Syscall = Instance["exports"]["syscall"];
let module64: WebAssembly.Module | undefined;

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
