// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import {
  user_function_imports_supported,
  user_poll_function_imports_supported,
  user_poll_thread_pointer_supported,
} from "../src/user-functions.ts";
import { user_module_imports_supported } from "../src/wasm.ts";

const leb = (value: number) => {
  const bytes: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return bytes;
};

const text = (value: string) => {
  const bytes = [...new TextEncoder().encode(value)];
  return [...leb(bytes.length), ...bytes];
};

const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];

function address_import_module(
  firstParameter: number,
  secondParameter: number,
  result: number,
  exportEntry = true,
) {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const addressType = [0x60, 2, firstParameter, secondParameter, 1, result];
  const startType = [0x60, 0, 0];
  const types = [2, ...addressType, ...startType];
  const imports = [1, ...text("linux_dlopen_v1"), ...text("address"), 0, 0];
  const functions = [1, 1];
  const exports = exportEntry ? [1, ...text("_start"), 0, 1] : [0];
  const code = [1, 2, 0, 0x0b];
  return new Uint8Array([
    ...header,
    ...section(1, types),
    ...section(2, imports),
    ...section(3, functions),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

test("dynamic-loader address import matches wasm32 and wasm64 typed providers", () => {
  for (const address of ["i32", "i64"] as const) {
    const pointer = address === "i64" ? 0x7e : 0x7f;
    const bytes = address_import_module(pointer, pointer, 0x7f);
    assert.doesNotThrow(() => new WebAssembly.Module(bytes));
    assert.equal(user_function_imports_supported(bytes, address, true), true, address);
  }
});

test("dynamic-loader address import rejects a wrong result or pointer width", () => {
  const i32 = 0x7f;
  const i64 = 0x7e;
  const wrongResult = address_import_module(i64, i64, i64);
  const wrongPointer = address_import_module(i32, i64, i32);
  assert.doesNotThrow(() => new WebAssembly.Module(wrongResult));
  assert.doesNotThrow(() => new WebAssembly.Module(wrongPointer));
  assert.equal(user_function_imports_supported(wrongResult, "i64", true), false);
  assert.equal(user_function_imports_supported(wrongPointer, "i64", true), false);
});

function provider_import_module(result = 0x7f) {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = [2, 0x60, 0, 1, result, 0x60, 0, 0];
  const imports = [1, ...text("wasm_code_arena_v1"), ...text("create"), 0, 0];
  const functions = [1, 1];
  const exports = [1, ...text("_start"), 0, 1];
  const code = [1, 2, 0, 0x0b];
  return new Uint8Array([
    ...header,
    ...section(1, types),
    ...section(2, imports),
    ...section(3, functions),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

test("Worker provider function imports are opt-in and match declared Wasm signatures", () => {
  const bytes = provider_import_module();
  const functions = [
    { module: "wasm_code_arena_v1", name: "create", parameters: [], results: [0x7f] },
  ] as const;
  const imports = new WebAssembly.Module(bytes);
  const keys = new Set(["wasm_code_arena_v1\0create"]);

  assert.equal(user_module_imports_supported(imports), false);
  assert.equal(user_function_imports_supported(bytes, "i64", true), false);
  assert.equal(user_module_imports_supported(imports, keys), true);
  assert.equal(user_function_imports_supported(bytes, "i64", true, functions), true);
  assert.equal(
    user_function_imports_supported(bytes, "i64", true, [{ ...functions[0]!, results: [0x7e] }]),
    false,
  );
});

function signal_syscall_import_module(pointer: number, abiResult = 0x7f, operationResult = 0x7f) {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = [3, 0x60, 0, 1, abiResult, 0x60, 1, pointer, 1, operationResult, 0x60, 0, 0];
  const imports = [
    3,
    ...text("linux_signal_syscall_v1"),
    ...text("abi"),
    0,
    0,
    ...text("linux_signal_syscall_v1"),
    ...text("frame"),
    0,
    1,
    ...text("linux_signal_syscall_v1"),
    ...text("finish"),
    0,
    1,
  ];
  const functions = [1, 2];
  const exports = [1, ...text("_start"), 0, 3];
  const code = [1, 2, 0, 0x0b];
  return new Uint8Array([
    ...header,
    ...section(1, types),
    ...section(2, imports),
    ...section(3, functions),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

test("signal syscall imports have fixed i32 results and pointer-width addresses", () => {
  for (const address of ["i32", "i64"] as const) {
    const pointer = address === "i64" ? 0x7e : 0x7f;
    const bytes = signal_syscall_import_module(pointer);
    assert.doesNotThrow(() => new WebAssembly.Module(bytes));
    assert.equal(user_function_imports_supported(bytes, address, true), true, address);
  }
});

test("signal syscall import admission rejects wrong result or pointer widths", () => {
  const i32 = 0x7f;
  const i64 = 0x7e;
  const wrongFramePointer = signal_syscall_import_module(i32);
  const wrongAbiResult = signal_syscall_import_module(i64, i64);
  const wrongFrameResult = signal_syscall_import_module(i64, i32, i64);
  assert.doesNotThrow(() => new WebAssembly.Module(wrongFramePointer));
  assert.doesNotThrow(() => new WebAssembly.Module(wrongAbiResult));
  assert.doesNotThrow(() => new WebAssembly.Module(wrongFrameResult));
  assert.equal(user_function_imports_supported(wrongFramePointer, "i64", true), false);
  assert.equal(user_function_imports_supported(wrongAbiResult, "i64", true), false);
  assert.equal(user_function_imports_supported(wrongFrameResult, "i64", true), false);
});

test("function import admission still requires an exported _start when requested", () => {
  const bytes = address_import_module(0x7f, 0x7f, 0x7f, false);
  assert.doesNotThrow(() => new WebAssembly.Module(bytes));
  assert.equal(user_function_imports_supported(bytes, "i32", true), false);
  assert.equal(user_function_imports_supported(bytes, "i32", false), true);
});

function poll_function_import(
  moduleName: string,
  name: string,
  parameters: number[],
  result: number,
) {
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const type = [1, 0x60, parameters.length, ...parameters, 1, result];
  const imports = [1, ...text(moduleName), ...text(name), 0, 0];
  return new Uint8Array([...header, ...section(1, type), ...section(2, imports)]);
}

test("side-module poll checkpoints use exact () -> i32 providers at both address widths", () => {
  for (const address of ["i32", "i64"] as const) {
    for (const moduleName of ["linux_user_poll_v1", "linux_user_poll_v2"])
      assert.equal(
        user_poll_function_imports_supported(
          poll_function_import(moduleName, "checkpoint", [], 0x7f),
          address,
        ),
        true,
        `${address} ${moduleName}`,
      );
    assert.equal(
      user_poll_function_imports_supported(
        poll_function_import("linux_user_poll_v2", "checkpoint", [], 0x7e),
        address,
      ),
      false,
      `${address} rejects i64 result`,
    );
    assert.equal(
      user_poll_function_imports_supported(
        poll_function_import("linux_user_poll_v1", "checkpoint", [0x7f], 0x7f),
        address,
      ),
      false,
      `${address} rejects an added parameter`,
    );
    assert.equal(
      user_poll_function_imports_supported(
        poll_function_import("linux_user_poll_v2", "unknown", [], 0x7f),
        address,
      ),
      false,
      `${address} rejects unknown poll names`,
    );
  }
});

test("side-module poll thread pointer accepts only mutable pointer-width globals", () => {
  for (const address of ["i32", "i64"] as const) {
    const value = address === "i64" ? 0x1234n : 0x1234;
    const correct = new WebAssembly.Global({ value: address, mutable: true }, value);
    const wrongWidth = new WebAssembly.Global(
      { value: address === "i64" ? "i32" : "i64", mutable: true },
      address === "i64" ? 0x1234 : 0x1234n,
    );
    const immutable = new WebAssembly.Global({ value: address, mutable: false }, value);
    assert.equal(user_poll_thread_pointer_supported(correct, address), true, address);
    assert.equal(user_poll_thread_pointer_supported(wrongWidth, address), false, address);
    assert.equal(user_poll_thread_pointer_supported(immutable, address), false, address);
  }
});
