// SPDX-License-Identifier: MIT

// The top-level syscall never needs the nested IRQ save. Keep the i64
// stack snapshot and both context transitions inside Wasm. Only exceptional
// exits need to read saved values from JS.
let frame_module: WebAssembly.Module | undefined;

export type KernelFrame = {
  run: () => void;
  saved: WebAssembly.Global;
  phase: WebAssembly.Global;
  stage: WebAssembly.Global;
};

function compile_frame() {
  const section = (tag: number, data: number[]) => {
    if (data.length >= 128) throw new Error("kernel frame section exceeds short encoding");
    return [tag, data.length, ...data];
  };
  const name = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const func = (key: string, type: number) => [...name("e"), ...name(key), 0, type];
  const field = (key: string, index: number) => [...name(key), 3, index];
  const exports = [
    ...name("run"),
    0,
    3,
    ...field("saved", 1),
    ...field("phase", 2),
    ...field("stage", 3),
  ];
  const imports = [
    ...func("context", 0),
    ...func("invoke", 1),
    ...func("invalid", 1),
    ...name("e"),
    ...name("stack"),
    3,
    0x7e,
    1,
  ];
  const i32 = [0x7f, 1, 0x41, 0, 0x0b];
  const i64 = [0x7e, 1, 0x42, 0, 0x0b];
  const stage = (value: number) => [0x41, value, 0x24, 3];
  // Reject anything other than i32 0 or 1 before entering the next stage.
  const validate = [0x41, 1, 0x4b, 0x04, 0x40, 0x10, 2, 0x0b];
  const run = [
    0,
    0x23,
    0,
    0x24,
    1, // saved = stack
    0x41,
    2,
    0x10,
    0,
    0x24,
    2, // phase = context(2)
    0x23,
    2,
    ...validate,
    ...stage(1),
    0x10,
    1, // invoke()
    ...stage(2),
    0x23,
    2,
    0x10,
    0,
    ...validate, // context(phase)
    ...stage(0), // idle, even if the next call traps before executing its body
    0x0b,
  ];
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
      ...section(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 0]),
      ...section(2, [4, ...imports]),
      ...section(3, [1, 1]),
      ...section(6, [3, ...i64, ...i32, ...i32]),
      ...section(7, [4, ...exports]),
      ...section(10, [1, run.length, ...run]),
    ]),
  );
}

export function kernel_frame64(
  stack: WebAssembly.Global,
  context: WebAssembly.ExportValue,
  invoke: () => void,
): KernelFrame {
  const invalid = () => {
    throw new Error("invalid user context execution ABI");
  };
  const frame = new WebAssembly.Instance((frame_module ??= compile_frame()), {
    e: { stack, context, invoke, invalid },
  });
  return frame.exports as KernelFrame;
}
