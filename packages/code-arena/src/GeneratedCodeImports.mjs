// SPDX-License-Identifier: MIT

import { GeneratedCodeArena } from "./GeneratedCodeArena.mjs";

const maxArenaId = 0x7fffffff;
const maxGeneration = 0xffffffff;

function generationKey(value) {
  // Wasm i32 crosses the JS boundary as a signed Number. The caller stores
  // generation numbers as uint32_t.
  if (!Number.isInteger(value) || value < -0x80000000 || value > maxGeneration) return undefined;
  return value >>> 0;
}

/**
 * A private import adapter for a fixed process memory. The slot and byte
 * limits apply to each arena, and maxArenas bounds the number of live arenas.
 */
export function createGeneratedCodeImports({
  memory,
  helpers,
  maxSlots,
  maxBytes,
  maxArenas = 1,
  codeCache = null,
  onPublishError = null,
}) {
  if (!Number.isInteger(maxArenas) || maxArenas <= 0 || maxArenas > maxArenaId)
    throw new RangeError("invalid generated code arena capacity");
  const maxBytesBig = BigInt(maxBytes);
  let hasOnPublishError = typeof onPublishError === "function";
  const arenas = new Map();
  let nextId = 1;
  let activeInvocations = 0;
  let retired = false;
  let lastArenaId = -1;
  let lastArena = null;
  let cachedBuffer = null;
  let cachedCapNum = -1;
  let cachedCapacityBig = 0n;

  function getArenaFast(id) {
    if (id === lastArenaId && lastArena !== null) return lastArena;
    const record = arenas.get(id);
    if (record !== undefined) {
      lastArenaId = id;
      lastArena = record;
    }
    return record;
  }

  function create() {
    if (retired || arenas.size >= maxArenas || nextId > maxArenaId) return 0;
    try {
      const arena = new GeneratedCodeArena({ memory, helpers, maxSlots, maxBytes, codeCache });
      const id = nextId;
      const record = {
        arena,
        active: 0,
        lastGeneration: -1,
        generations: new Map(),
        lastGenRaw: undefined,
        lastGenKey: -1,
        lastGenLease: null,
      };
      arenas.set(id, record);
      lastArenaId = id;
      lastArena = record;
      nextId++;
      return id;
    } catch {
      return 0;
    }
  }

  function destroy(id) {
    if (retired) return 0;
    const record = getArenaFast(id);
    if (!record || record.active !== 0) return 0;
    try {
      record.arena.close();
    } finally {
      record.generations.clear();
      record.lastGenRaw = undefined;
      record.lastGenKey = -1;
      record.lastGenLease = null;
      arenas.delete(id);
      if (id === lastArenaId) {
        lastArenaId = -1;
        lastArena = null;
      }
    }
    return 1;
  }

  function publish(id, generation, bytes, size, count) {
    if (retired) return 0n;
    const record = getArenaFast(id);
    if (!record) return 0n;
    const key = generationKey(generation);
    if (key === undefined || key <= record.lastGeneration) return 0n;
    if (!Number.isInteger(count) || count <= 0 || count > maxArenaId) return 0n;
    if (typeof bytes !== "bigint" || typeof size !== "bigint" || bytes < 0n || size <= 0n)
      return 0n;
    if (size > maxBytesBig) return 0n;

    const buffer = memory.buffer;
    if (!buffer) return 0n;
    const capNum = buffer.byteLength;
    if (buffer !== cachedBuffer || capNum !== cachedCapNum) {
      cachedBuffer = buffer;
      cachedCapNum = capNum;
      cachedCapacityBig = BigInt(capNum);
    }
    const capacity = cachedCapacityBig;
    if (bytes > capacity || size > capacity - bytes) return 0n;

    try {
      const view = new Uint8Array(buffer, Number(bytes), Number(size));
      const lease = record.arena.publish(view, count);
      record.generations.set(key, lease);
      record.lastGeneration = key;
      record.lastGenRaw = generation;
      record.lastGenKey = key;
      record.lastGenLease = lease;
      return BigInt(lease.firstSlot);
    } catch (err) {
      if (hasOnPublishError) {
        try {
          onPublishError(err, { id, generation, size, count });
        } catch {
          // Never let error reporting throw across the Wasm boundary.
        }
      }
      return 0n;
    }
  }

  function release(id, generation) {
    if (retired) return 0;
    const record = getArenaFast(id);
    if (!record) return 0;
    let key;
    let lease;
    if (generation === record.lastGenRaw && record.lastGenLease !== null) {
      key = record.lastGenKey;
      lease = record.lastGenLease;
    } else {
      key = generationKey(generation);
      if (key === undefined) return 0;
      lease = key === record.lastGenKey && record.lastGenLease !== null
        ? record.lastGenLease
        : record.generations.get(key);
    }
    if (!lease || !record.arena.release(lease)) return 0;
    record.generations.delete(key);
    if (record.lastGenKey === key) {
      record.lastGenRaw = undefined;
      record.lastGenKey = -1;
      record.lastGenLease = null;
    }
    return 1;
  }

  function invoke(id, generation, ordinal, frame) {
    if (retired) throw new TypeError("unknown generated code arena or generation");
    const record = getArenaFast(id);
    if (!record) throw new TypeError("unknown generated code arena or generation");
    let lease;
    if (generation === record.lastGenRaw && record.lastGenLease !== null) {
      lease = record.lastGenLease;
    } else {
      const key = generationKey(generation);
      if (key === undefined) throw new TypeError("unknown generated code arena or generation");
      if (key === record.lastGenKey && record.lastGenLease !== null) {
        lease = record.lastGenLease;
        record.lastGenRaw = generation;
      } else {
        lease = record.generations.get(key);
        if (!lease) throw new TypeError("unknown generated code arena or generation");
        record.lastGenRaw = generation;
        record.lastGenKey = key;
        record.lastGenLease = lease;
      }
    }
    record.active++;
    activeInvocations++;
    try {
      return record.arena.invoke(lease, ordinal, frame);
    } finally {
      record.active--;
      if (--activeInvocations === 0 && retired) closeArenas();
    }
  }

  function closeArenas() {
    try {
      for (const record of arenas.values()) {
        try {
          record.arena.close();
        } catch {
          // Ignore individual arena close errors so remaining arenas/caches still tear down.
        } finally {
          record.generations.clear();
          record.lastGenRaw = undefined;
          record.lastGenKey = -1;
          record.lastGenLease = null;
        }
      }
    } finally {
      arenas.clear();
      lastArenaId = -1;
      lastArena = null;
      cachedBuffer = null;
      cachedCapNum = -1;
      cachedCapacityBig = 0n;
      memory = null;
      helpers = null;
      codeCache = null;
      onPublishError = null;
      hasOnPublishError = false;
    }
  }

  // Exec can replace the instance from inside a generated call. Existing
  // invocations retain their tables until the whole call stack has unwound.
  function retire() {
    if (retired) return;
    retired = true;
    if (activeInvocations === 0) closeArenas();
  }

  function close() {
    if (activeInvocations !== 0) throw new Error("cannot close generated code imports during invocation");
    retire();
  }

  const operations = { create, destroy, publish, release, invoke };
  return { imports: { wasm_code_arena_v1: operations, fex_jit_v1: operations }, close, retire };
}
