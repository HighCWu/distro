// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { loadWorkerImportProviders } from "../src/worker-imports.ts";
import { prepare_wasm_dynamic_tail_calls } from "../src/wasm-binary.ts";

test("kernel loadWorkerImportProviders loads @wasys-dev/code-arena/posix-exec-worker and transforms dylink modules cleanly", async () => {
  const providerUrl = new URL("../../code-arena/src/posix-exec-worker-provider.js", import.meta.url).href;
  const loaded = await loadWorkerImportProviders(
    [{ id: "posix-exec", module: providerUrl, options: { maxSlots: 32, lookupTableCapacity: 2048 } }],
    () => {},
  );
  assert.equal(loaded.length, 1);
  const { provider } = loaded[0]!;
  assert.equal(typeof provider.transformModule, "function");

  // Construct a minimal Wasm64 module with an internal fixed-max table 0 (never exported!)
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id: number, b: number[]) => [id, ...lebU32(b.length), ...b];
  const str = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n: number) {
    const out: number[] = [];
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return out;
  }
  const mod = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("__indirect_function_table"), 0x01, 0x70, 0x04, 0x04, // imported table64 min=4
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [
      2,
      ...str("call_raw"), 0x00, 1,
      ...str("__indirect_function_table"), 0x01, 0x00,
    ]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x04, 0x7e, 0x42, 0x01, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);

  // Verify dynamic tail-call transform runs BEFORE provider.transformModule without multi-memory rejection!
  const tailPrepared = prepare_wasm_dynamic_tail_calls(mod);
  assert.equal(tailPrepared.bytes instanceof Uint8Array, true);

  const transformed = provider.transformModule!(tailPrepared.bytes, { dynamic: true, address: "i64" });
  const wasmBytes = transformed instanceof Uint8Array ? transformed : transformed.wasmBytes;
  const meta = transformed instanceof Uint8Array ? undefined : transformed.meta;
  const execSab = transformed instanceof Uint8Array ? undefined : transformed.execSab;
  assert.equal(WebAssembly.validate(wasmBytes.slice()), true);
  assert.equal(execSab instanceof SharedArrayBuffer, true);

  const mem = new WebAssembly.Memory({
    initial: 512n,
    maximum: 512n,
    shared: true,
    address: "i64",
  } as unknown as WebAssembly.MemoryDescriptor);
  const table = new WebAssembly.Table({
    initial: 4n,
    element: "anyfunc",
    address: "i64",
  } as unknown as WebAssembly.TableDescriptor);
  let inst!: WebAssembly.Instance;
  const adapter = provider.createInstance({
    module: new WebAssembly.Module(wasmBytes.slice()),
    memory: mem,
    address: "i64",
    getMainInstance: () => inst,
    transformMeta: meta,
    sharedExecSab: execSab,
    emit() {},
  });

  // Never touches reserved "env" namespace — imports lookup memory via "wasm_exec_mem"
  assert.equal("env" in (adapter.imports ?? {}), false);
  assert.equal("wasm_exec_mem" in (adapter.imports ?? {}), true);

  inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes.slice()), {
    env: { memory: mem, __indirect_function_table: table },
    ...adapter.imports,
  });
  adapter.onInstantiated?.(inst);

  assert.equal((inst.exports.call_raw as (p: bigint, x: bigint) => bigint)(1n, 10n), 41n);
  assert.equal(typeof adapter.resolveTableFunction?.(1n), "function");
  assert.equal((adapter.resolveTableFunction!(1n) as (x: bigint) => bigint)(10n), 41n);
  assert.deepEqual(adapter.beforeSyscall?.(222, 0n, 4096n, 0x5n, 0x22n, -1n, 0n), {
    args: [0n, 4096n, 0x1n, 0x22n, -1n, 0n],
  });
  assert.deepEqual(adapter.beforeSyscall?.(222, 0n, 4096n, 0x7n, 0x22n, -1n, 0n), {
    returnValue: -13n,
  });
  adapter.retire?.();
});
