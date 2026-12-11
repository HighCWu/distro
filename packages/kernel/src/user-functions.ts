// SPDX-License-Identifier: MIT
import { read_wasm_function_import_probe } from "./wasm_binary.ts";
import type { WorkerImportFunctionSignature, WorkerImportValueType } from "./worker-imports.ts";

const leb = (n: number): number[] =>
  n < 128 ? [n] : [(n & 127) | 128, ...leb(Math.floor(n / 128))];
const string = (s: string) => {
  const b = [...new TextEncoder().encode(s)];
  return [...leb(b.length), ...b];
};
const section = (id: number, b: number[] | Uint8Array) => [id, ...leb(b.length), ...b];
const header = [0, 97, 115, 109, 1, 0, 0, 0];
const providers = new Map<string, WebAssembly.Imports>();

/** Only typed inert Wasm functions are supplied. Ordinary JS functions would
 * silently accept incompatible Wasm signatures and erase the ABI mismatch. */
function typed_providers(address: "i32" | "i64") {
  const cached = providers.get(address);
  if (cached) return cached;
  const w = address === "i64" ? 0x7e : 0x7f,
    i = 0x7f;
  const signatures: [string, string, number[], number | null][] = [
    ["linux", "syscall", Array(7).fill(w), w],
    ["linux", "syscall_v2", Array(7).fill(w), w],
    ["linux", "get_thread_area", [], w],
    ["linux", "copy_siginfo", [w], i],
    ["linux_signal_v1", "frame", [w, w], i],
    ["linux_signal_v1", "finish", [w, w], i],
    ["linux_signal_syscall_v1", "abi", [], i],
    ["linux_signal_syscall_v1", "frame", [w], i],
    ["linux_signal_syscall_v1", "finish", [w], i],
    ["linux_signal_cancel_v1", "abi", [], i],
    ["linux_mmap_init_v1", "copy", [w, w], i],
    ["linux_fork_v1", "checkpoint", [w], i],
    ["linux_user_poll_v1", "checkpoint", [], i],
    ["linux_user_poll_v1", "poll_needed", [], i],
    ["linux_user_poll_v2", "checkpoint", [], i],
    ["linux_user_poll_v2", "poll_needed", [], i],
    ["linux_vfs_seq_v1", "read", [], 0x7e],
    ["linux_vfs_seq_v1", "ino_seq", [0x7e], 0x7e],
    ["linux_vfs_seq_v1", "ino_dirty", [0x7e, 0x7e], 0x7e],
    ["linux_dlopen_v1", "abi", [], i],
    ["linux_dlopen_v1", "link_map_abi", [], i],
    ["linux_dlopen_v1", "open", [w, i], w],
    ["linux_dlopen_v1", "symbol", [w, w], w],
    ["linux_dlopen_v1", "address", [w, w], i],
    ["linux_dlopen_v1", "valid", [w], i],
    ["linux_dlopen_v1", "error", [w, w], i],
    ["_execution", "_start", [], null],
  ];
  const code = signatures.flatMap(([, , , result]) => {
    const body = result === null ? [0, 0x0b] : [0, result === 0x7e ? 0x42 : 0x41, 0, 0x0b];
    return [...leb(body.length), ...body];
  });
  const module = new WebAssembly.Module(
    new Uint8Array([
      ...header,
      ...section(1, [
        signatures.length,
        ...signatures.flatMap(([, , args, result]) => [
          0x60,
          ...leb(args.length),
          ...args,
          ...(result === null ? [0] : [1, result]),
        ]),
      ]),
      ...section(3, [signatures.length, ...signatures.map((_, n) => n)]),
      ...section(7, [
        signatures.length,
        ...signatures.flatMap((_, n) => [...string(String(n)), 0, n]),
      ]),
      ...section(10, [signatures.length, ...code]),
    ]),
  );
  const functions = new WebAssembly.Instance(module).exports;
  const result: WebAssembly.Imports = Object.create(null);
  signatures.forEach(([module, name], n) => {
    const namespace = result[module] ?? (result[module] = Object.create(null));
    namespace[name] = functions[String(n)]!;
  });
  providers.set(address, result);
  return result;
}

function typed_function_imports_supported(
  types: Uint8Array,
  functions: { module: string; name: string; typeIndex: number }[],
  address: "i32" | "i64",
) {
  if (!functions.length) return true;
  const imports = functions.flatMap(({ module, name, typeIndex }) => [
    ...string(module),
    ...string(name),
    0,
    ...leb(typeIndex),
  ]);
  try {
    const probe = new WebAssembly.Module(
      new Uint8Array([
        ...header,
        ...section(1, types),
        ...section(2, [...leb(functions.length), ...imports]),
      ]),
    );
    new WebAssembly.Instance(probe, typed_providers(address));
    return true;
  } catch (error) {
    if (
      error instanceof WebAssembly.LinkError ||
      error instanceof WebAssembly.CompileError ||
      error instanceof TypeError
    )
      return false;
    throw error;
  }
}

function read_function_types(types: Uint8Array): WorkerImportValueType[][][] | null {
  let offset = 0;
  const read_u32 = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      if (offset >= types.length || shift > 28) return null;
      const byte = types[offset++]!;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value >>> 0;
      shift += 7;
    }
  };
  const count = read_u32();
  if (count === null) return null;
  const signatures: WorkerImportValueType[][][] = [];
  for (let index = 0; index < count; index++) {
    // Provider imports currently use the MVP function type form. Keep the
    // admission check conservative for recursive/GC type sections.
    if (types[offset++] !== 0x60) return null;
    const parameterCount = read_u32();
    if (parameterCount === null || offset + parameterCount > types.length) return null;
    const parameters = Array.from(types.subarray(offset, offset + parameterCount));
    offset += parameterCount;
    const resultCount = read_u32();
    if (resultCount === null || offset + resultCount > types.length) return null;
    const results = Array.from(types.subarray(offset, offset + resultCount));
    offset += resultCount;
    const validType = (value: number): value is WorkerImportValueType =>
      value === 0x7f ||
      value === 0x7e ||
      value === 0x7d ||
      value === 0x7c ||
      value === 0x7b ||
      value === 0x70 ||
      value === 0x6f;
    if (!parameters.every(validType) || !results.every(validType)) return null;
    signatures.push([parameters, results]);
  }
  return offset === types.length ? signatures : null;
}

const same_types = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** Precommit admission only: never instantiate the user's executable. Copy its
 * type section verbatim and link a function-import-only module against inert
 * typed providers. No user function, start section, data or memory is present.
 * The engine checks parameter/result types, including same-arity mismatches. */
export function user_function_imports_supported(
  bytes: Uint8Array,
  address: "i32" | "i64",
  requireEntry = false,
  workerImportFunctions: readonly WorkerImportFunctionSignature[] = [],
) {
  const { types, functions, entryType } = read_wasm_function_import_probe(bytes);
  const extensions = new Map(
    workerImportFunctions.map((signature) => [`${signature.module}\0${signature.name}`, signature]),
  );
  const hasExtensionImport = functions.some(({ module, name }) =>
    extensions.has(`${module}\0${name}`),
  );
  let admitted = functions;
  if (hasExtensionImport) {
    const parsedTypes = read_function_types(types);
    if (!parsedTypes) return false;
    admitted = [];
    for (const fn of functions) {
      const signature = extensions.get(`${fn.module}\0${fn.name}`);
      if (!signature) {
        admitted.push(fn);
        continue;
      }
      const actual = parsedTypes[fn.typeIndex];
      if (
        !actual ||
        !actual[0] ||
        !actual[1] ||
        !same_types(actual[0], signature.parameters) ||
        !same_types(actual[1], signature.results)
      )
        return false;
    }
  }
  if (requireEntry) {
    if (entryType === undefined) return false;
    admitted.push({ module: "_execution", name: "_start", typeIndex: entryType });
  }
  return typed_function_imports_supported(types, admitted, address);
}

/** Validate only the checkpoint imports used by side modules. Other dynamic
 * imports must be checked against their own providers by the loader. */
export function user_poll_function_imports_supported(bytes: Uint8Array, address: "i32" | "i64") {
  const { types, functions } = read_wasm_function_import_probe(bytes);
  const poll = functions.filter(
    ({ module }) => module === "linux_user_poll_v1" || module === "linux_user_poll_v2",
  );
  if (poll.some(({ name }) => name !== "checkpoint" && name !== "poll_needed")) return false;
  return typed_function_imports_supported(types, poll, address);
}

/** Probe a supplied TLS global against the only host-global import permitted
 * for side modules. The tiny module has no user code, memories or start. */
export function user_poll_thread_pointer_supported(
  provider: WebAssembly.Global,
  address: "i32" | "i64",
) {
  const valueType = address === "i64" ? 0x7e : 0x7f;
  const imports = [
    ...leb(1),
    ...string("linux_user_poll_v2"),
    ...string("thread_pointer"),
    3, // global import
    valueType,
    1, // mutable
  ];
  try {
    const probe = new WebAssembly.Module(new Uint8Array([...header, ...section(2, imports)]));
    new WebAssembly.Instance(probe, {
      linux_user_poll_v2: { thread_pointer: provider },
    });
    return true;
  } catch (error) {
    if (error instanceof WebAssembly.LinkError || error instanceof WebAssembly.CompileError)
      return false;
    throw error;
  }
}
