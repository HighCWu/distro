// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import {
  POSIX_EXEC_IMPORT_NAMESPACE,
  createPosixExecWorkerProvider,
} from "../src/posix-exec-worker-provider.js";
import { encodeWfrgBundle } from "../src/fragment-packer.js";
import { PROT_EXEC, PROT_READ, PROT_WRITE } from "../src/posix-exec-arena.js";

function buildStandardPosixCallerModule() {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }
  return new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 0x08, // table64 min=8
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [
      3,
      ...str("static_fn"), 0x00, 0,
      ...str("call_raw"), 0x00, 1,
      ...str("__indirect_function_table"), 0x01, 0x00,
    ]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x05, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);
}

test("posix-exec-worker provider transforms standard Wasm64 binary, executes ((fn_t)buf)(x), and handles syscalls", () => {
  const provider = createPosixExecWorkerProvider({ maxSlots: 64, lookupTableCapacity: 4096 });
  const rawBytes = buildStandardPosixCallerModule();
  const { wasmBytes, meta } = provider.transformModule(rawBytes, { dynamic: false, address: "i64" });

  assert.equal(meta.missHandlerSlot, 8);
  assert.equal(meta.table0InitialSize, 8);

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 8n, element: "anyfunc", address: "i64" });
  let mainInst = null;
  const adapter = provider.createInstance({
    memory: mem,
    address: "i64",
    getMainInstance: () => mainInst,
    transformMeta: meta,
  });

  mainInst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {
    env: { memory: mem, table },
    ...adapter.imports,
  });
  adapter.onInstantiated(mainInst);

  // 1) Static call_indirect works without overhead
  assert.equal(mainInst.exports.call_raw(1n, 10n), 35n);

  // 2) mmap(PROT_EXEC) + lazy resolveMiss + ((fn_t)buf)(x)
  const buf = 0x01800000n;
  const bundle = encodeWfrgBundle([
    {
      offset: 0,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([0x00, 0x20, 0x00, 0x42, 0x07, 0x7e, 0x42, 0x02, 0x7c, 0x0b]),
    },
  ]);
  new Uint8Array(mem.buffer, Number(buf), bundle.byteLength).set(bundle);
  assert.equal(adapter.onSyscall(222, buf, BigInt(bundle.byteLength), BigInt(PROT_READ | PROT_EXEC), buf, 0x22n), undefined);
  assert.equal(mainInst.exports.call_raw(buf, 10n), 72n);

  // 3) Host-side resolveTableFunction (used by pthread_create / sigaction)
  const hostResolved = adapter.resolveTableFunction(buf);
  assert.equal(typeof hostResolved, "function");
  assert.equal(hostResolved(10n), 72n);

  // 4) prctl(PR_SET_MDWE) blocks subsequent mprotect(PROT_EXEC) with -EACCES (-13)
  assert.equal(adapter.onSyscall(167, 65n, 1n, 0n, 0n), 0n);
  assert.equal(adapter.onSyscall(167, 66n, 0n, 0n, 0n), 1n);
  assert.equal(
    adapter.onSyscall(226, 0x01810000n, 4096n, BigInt(PROT_READ | PROT_EXEC), -38n),
    -13n,
  );
  assert.equal(adapter.onSyscall(167, 65n, 0n, 0n, 0n), 0n);

  // 5) mremap & munmap
  const buf2 = 0x01820000n;
  assert.equal(adapter.onSyscall(216, buf, BigInt(bundle.byteLength), BigInt(bundle.byteLength), buf2, 0n), undefined);
  assert.equal(mainInst.exports.call_raw(buf2, 10n), 72n);
  assert.equal(adapter.onSyscall(215, buf2, BigInt(bundle.byteLength), 0n, 0n), undefined);
  assert.equal(adapter.resolveTableFunction(buf2), null);

  assert.equal(POSIX_EXEC_IMPORT_NAMESPACE, "wasm_exec_mem");
  adapter.retire();
});
