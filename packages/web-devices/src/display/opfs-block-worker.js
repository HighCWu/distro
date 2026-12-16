// SPDX-License-Identifier: MIT
// Sparse-extent, clean-flush, and snapshot metadata persistence adapted from
// pithings/unkernel (js/core/opfs-disk.ts & js/core/block.ts, MIT);
// see THIRD_PARTY_NOTICES.md.

let fileHandle = null;
let syncHandle = null;
let dirtySinceFlush = false;
let diskRoot = null;
let diskName = "";
let diskTotalBytes = 0;
let diskUid = "";
let diskWriteGeneration = 0;
let diskSealed = false;
let metaDirty = false;
let scratchBuffer = null;
let cachedScratchLen = 0;
let cachedScratchView = null;
function postWorkerMessage(msg, transfer) {
  const scope = typeof self !== "undefined" ? self : globalThis;
  if (transfer) {
    scope.postMessage(msg, transfer);
  } else {
    scope.postMessage(msg);
  }
}
const EMPTY_U8 = new Uint8Array(0);
const WORKER_ZERO_PAGE_SIZE = 4096;
let knownZeroPages = null;
let skippedZeroWrites = 0;

function isAllZero(bytes) {
  const len = bytes.byteLength;
  const limit = len - 3;
  let i = 0;
  for (; i < limit; i += 4) {
    if ((bytes[i] | bytes[i + 1] | bytes[i + 2] | bytes[i + 3]) !== 0) {
      return false;
    }
  }
  for (; i < len; i += 1) {
    if (bytes[i] !== 0) {
      return false;
    }
  }
  return true;
}

function arePagesKnownZero(offset, length) {
  if (!knownZeroPages || length <= 0) {
    return false;
  }
  const firstPage = Math.floor(offset / WORKER_ZERO_PAGE_SIZE);
  const lastPage = Math.floor((offset + length - 1) / WORKER_ZERO_PAGE_SIZE);
  for (let page = firstPage; page <= lastPage; page += 1) {
    if ((knownZeroPages[page >>> 5] & (1 << (page & 31))) === 0) {
      return false;
    }
  }
  return true;
}

function markKnownZeroPages(offset, length) {
  if (!knownZeroPages || length <= 0) {
    return;
  }
  const firstFullPage = Math.ceil(offset / WORKER_ZERO_PAGE_SIZE);
  const lastExclusivePage = Math.floor((offset + length) / WORKER_ZERO_PAGE_SIZE);
  for (let page = firstFullPage; page < lastExclusivePage; page += 1) {
    knownZeroPages[page >>> 5] |= 1 << (page & 31);
  }
}

function clearKnownZeroPages(offset, length) {
  if (!knownZeroPages || length <= 0) {
    return;
  }
  const firstPage = Math.floor(offset / WORKER_ZERO_PAGE_SIZE);
  const lastPage = Math.floor((offset + length - 1) / WORKER_ZERO_PAGE_SIZE);
  for (let page = firstPage; page <= lastPage; page += 1) {
    knownZeroPages[page >>> 5] &= ~(1 << (page & 31));
  }
}
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Utf8(str) {
  const bytes = TEXT_ENCODER.encode(str);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function computeMetaCrc32(uid, writeGeneration, totalBytes) {
  return crc32Utf8(`${uid}\n${writeGeneration}\n${totalBytes}`);
}

function generateDiskUid(name) {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `opfs-${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function readDiskMeta(root, name, mainFileHandle) {
  if (!root || typeof root.getFileHandle !== "function") return null;
  try {
    const metaHandle = await root.getFileHandle(`${name}.meta`, { create: false });
    if (!metaHandle || metaHandle === mainFileHandle || typeof metaHandle.getFile !== "function") {
      return null;
    }
    const file = await metaHandle.getFile();
    const rawText = typeof file?.text === "function"
      ? await file.text()
      : TEXT_DECODER.decode(new Uint8Array(await file.arrayBuffer()));
    if (!rawText) return null;
    const parsed = JSON.parse(rawText);
    if (
      !parsed ||
      typeof parsed.uid !== "string" ||
      parsed.uid.length === 0 ||
      !Number.isSafeInteger(parsed.writeGeneration) ||
      parsed.writeGeneration < 0 ||
      !Number.isSafeInteger(parsed.totalBytes) ||
      parsed.totalBytes <= 0 ||
      parsed.crc32 !== computeMetaCrc32(parsed.uid, parsed.writeGeneration, parsed.totalBytes)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeDiskMeta(root, name, mainFileHandle, uid, writeGeneration, totalBytes) {
  if (!root || typeof root.getFileHandle !== "function") return false;
  try {
    const metaHandle = await root.getFileHandle(`${name}.meta`, { create: true });
    if (!metaHandle || metaHandle === mainFileHandle || typeof metaHandle.createWritable !== "function") {
      return false;
    }
    const payload = JSON.stringify({
      uid,
      writeGeneration,
      totalBytes,
      crc32: computeMetaCrc32(uid, writeGeneration, totalBytes),
    });
    const writable = await metaHandle.createWritable();
    try {
      if (typeof writable.truncate === "function") {
        await writable.truncate(0);
      }
      await writable.write(payload);
    } finally {
      await writable.close();
    }
    return true;
  } catch {
    // Ignore .meta persistence failure on minimal mock storage roots.
  }
  return false;
}
const readOpts = { at: 0 };
const writeOpts = { at: 0 };
const transferList = [null];
const pendingQueue = [];
let pendingHead = 0;
let rpcActive = false;

function getScratchView(byteLength) {
  const len = byteLength >>> 0;
  if (len === 0) {
    return EMPTY_U8;
  }
  if (!scratchBuffer || scratchBuffer.byteLength < len) {
    let nextCap = scratchBuffer ? scratchBuffer.byteLength : 65536;
    while (nextCap < len) nextCap *= 2;
    scratchBuffer = new Uint8Array(nextCap);
    cachedScratchLen = 0;
    cachedScratchView = null;
  }
  if (len === scratchBuffer.byteLength) {
    return scratchBuffer;
  }
  if (cachedScratchLen === len && cachedScratchView) {
    return cachedScratchView;
  }
  cachedScratchLen = len;
  cachedScratchView = scratchBuffer.subarray(0, len);
  return cachedScratchView;
}

const FILE_ERROR_NAMES = {
  [-1]: "FILE_ERROR_FAILED",
  [-2]: "FILE_ERROR_IN_USE",
  [-3]: "FILE_ERROR_EXISTS",
  [-4]: "FILE_ERROR_NOT_FOUND",
  [-5]: "FILE_ERROR_ACCESS_DENIED",
  [-6]: "FILE_ERROR_TOO_MANY_OPENED",
  [-7]: "FILE_ERROR_NO_MEMORY",
  [-8]: "FILE_ERROR_NO_SPACE",
  [-9]: "FILE_ERROR_NOT_A_DIRECTORY",
  [-10]: "FILE_ERROR_INVALID_OPERATION",
  [-11]: "FILE_ERROR_SECURITY",
  [-12]: "FILE_ERROR_ABORT",
  [-13]: "FILE_ERROR_NOT_A_FILE",
  [-14]: "FILE_ERROR_NOT_EMPTY",
  [-15]: "FILE_ERROR_INVALID_URL",
  [-16]: "FILE_ERROR_IO",
};

function isTransientLockError(err) {
  const name = err?.name || "";
  const msg = err?.message || String(err || "");
  return (
    name === "NoModificationAllowedError" ||
    msg.includes("NoModificationAllowedError") ||
    msg.includes("Access Handles cannot be created")
  );
}

async function createSyncAccessHandleWithRetry(handle, maxAttempts = 6) {
  let delayMs = 10;
  for (let attempt = 1; ; attempt++) {
    try {
      return await handle.createSyncAccessHandle();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientLockError(err)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 160);
    }
  }
}

function clearWorkerState() {
  syncHandle = null;
  fileHandle = null;
  dirtySinceFlush = false;
  diskRoot = null;
  diskName = "";
  diskTotalBytes = 0;
  diskUid = "";
  diskWriteGeneration = 0;
  diskSealed = false;
  metaDirty = false;
  scratchBuffer = null;
  cachedScratchLen = 0;
  cachedScratchView = null;
  knownZeroPages = null;
  skippedZeroWrites = 0;
}

export async function handleOpfsWorkerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, op } = msg;

  try {
    if (op === "open") {
      const {
        name = "fex-disk.img",
        totalBytes,
        reset = false,
        deferFinalize = false,
        sparse = false,
        uid: requestedUid = null,
        writeGeneration: requestedWriteGen = 0,
      } = msg;
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
        throw new RangeError("OpfsBlockWorker open requires a positive totalBytes");
      }
      if (syncHandle) {
        try {
          if (dirtySinceFlush) {
            syncHandle.flush?.();
            dirtySinceFlush = false;
          }
          if (metaDirty && diskRoot && diskName) {
            await writeDiskMeta(diskRoot, diskName, fileHandle, diskUid, diskWriteGeneration, diskTotalBytes);
            metaDirty = false;
          }
        } catch {
          // ignore flush error before reopen
        } finally {
          try {
            syncHandle.close?.();
          } catch {
            // ignore close error before reopen
          }
          clearWorkerState();
        }
      }
      const root = await navigator.storage.getDirectory();
      fileHandle = await root.getFileHandle(name, { create: true });
      syncHandle = await createSyncAccessHandleWithRetry(fileHandle);
      dirtySinceFlush = false;
      diskRoot = root;
      diskName = name;
      diskTotalBytes = totalBytes;
      diskSealed = false;
      const existingMeta = await readDiskMeta(root, name, fileHandle);
      if (!reset && existingMeta && existingMeta.totalBytes === totalBytes) {
        diskUid =
          typeof requestedUid === "string" && requestedUid.length > 0
            ? requestedUid
            : existingMeta.uid;
        diskWriteGeneration = existingMeta.writeGeneration;
        metaDirty = diskUid !== existingMeta.uid;
      } else {
        diskUid =
          typeof requestedUid === "string" && requestedUid.length > 0
            ? requestedUid
            : existingMeta?.uid || generateDiskUid(name);
        diskWriteGeneration =
          Number.isSafeInteger(requestedWriteGen) && requestedWriteGen >= 0 ? requestedWriteGen : 0;
        metaDirty = true;
      }
      try {
        const existingSize = syncHandle.getSize();
        const totalPages = Math.ceil(totalBytes / WORKER_ZERO_PAGE_SIZE);
        knownZeroPages = new Uint32Array((totalPages + 31) >>> 5);
        skippedZeroWrites = 0;
        if (reset || existingSize === 0) {
          knownZeroPages.fill(0xffffffff);
        } else {
          const existingPages = Math.ceil(existingSize / WORKER_ZERO_PAGE_SIZE);
          for (let page = existingPages; page < totalPages; page += 1) {
            knownZeroPages[page >>> 5] |= 1 << (page & 31);
          }
        }
        const needsSeed = Boolean(reset) || (!sparse && existingSize !== totalBytes) || existingSize > totalBytes;
        if (needsSeed) {
          if (deferFinalize) {
            if (existingSize > 0) {
              syncHandle.truncate(0);
              syncHandle.flush();
            }
          } else {
            if (reset && existingSize > 0) {
              syncHandle.truncate(0);
            }
            if (!sparse) {
              syncHandle.truncate(totalBytes);
            } else if (existingSize > totalBytes) {
              syncHandle.truncate(totalBytes);
            }
            syncHandle.flush();
          }
        }
        postWorkerMessage({
          id,
          ok: true,
          existingSize,
          needsSeed,
          uid: diskUid,
          writeGeneration: diskWriteGeneration,
        });
      } catch (openErr) {
        try {
          syncHandle.close();
        } catch {
          // ignore
        }
        clearWorkerState();
        throw openErr;
      }
      return;
    }

    if (op === "close") {
      if (syncHandle) {
        try {
          if (dirtySinceFlush) {
            syncHandle.flush();
            dirtySinceFlush = false;
          }
          if (metaDirty && diskRoot && diskName) {
            await writeDiskMeta(diskRoot, diskName, fileHandle, diskUid, diskWriteGeneration, diskTotalBytes);
            metaDirty = false;
          }
        } finally {
          try {
            syncHandle.close();
          } finally {
            clearWorkerState();
          }
        }
      } else {
        clearWorkerState();
      }
      postWorkerMessage({ id, ok: true });
      return;
    }

    if (!syncHandle) {
      throw new Error("OpfsBlockWorker handle is not open");
    }

    if (op === "read") {
      const { offset, length } = msg;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > 0xffffffff
      ) {
        throw new RangeError("OpfsBlockWorker read requires non-negative safe integer offset and u32 length");
      }
      if (length === 0) {
        const empty = new ArrayBuffer(0);
        transferList[0] = empty;
        try {
          postWorkerMessage({ id, ok: true, buffer: empty, bytesRead: 0 }, transferList);
        } finally {
          transferList[0] = null;
        }
        return;
      }
      if (arePagesKnownZero(offset, length)) {
        const fileSize = syncHandle.getSize();
        const zeroBytesRead = offset >= fileSize ? 0 : Math.min(length, fileSize - offset);
        const zeroOut = new ArrayBuffer(length);
        transferList[0] = zeroOut;
        try {
          postWorkerMessage(
            { id, ok: true, buffer: zeroOut, bytesRead: zeroBytesRead, skippedZeroRead: true },
            transferList,
          );
        } finally {
          transferList[0] = null;
        }
        return;
      }
      const fileSize = syncHandle.getSize();
      if (offset >= fileSize) {
        const zeroOut = new ArrayBuffer(length);
        transferList[0] = zeroOut;
        try {
          postWorkerMessage({ id, ok: true, buffer: zeroOut, bytesRead: 0 }, transferList);
        } finally {
          transferList[0] = null;
        }
        return;
      }
      const scratchView = getScratchView(length);
      readOpts.at = offset;
      const bytesRead = syncHandle.read(scratchView, readOpts);
      if (bytesRead < 0 || bytesRead > length) {
        const signed = bytesRead | 0;
        const errName = FILE_ERROR_NAMES[signed] ?? "FILE_ERROR_UNKNOWN";
        throw new Error(
          `OpfsBlockWorker read failed at ${offset}: ${errName} (${signed}, raw=${bytesRead}, requested=${length})`,
        );
      }
      if (bytesRead < length) {
        scratchView.fill(0, bytesRead, length);
      }
      const out = scratchView.slice(0, length);
      transferList[0] = out.buffer;
      try {
        postWorkerMessage({ id, ok: true, buffer: out.buffer, bytesRead }, transferList);
      } finally {
        transferList[0] = null;
      }
      return;
    }

    if (op === "write") {
      const { offset, buffer } = msg;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !(buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer))
      ) {
        throw new RangeError("OpfsBlockWorker write requires non-negative safe integer offset and buffer");
      }
      const view =
        buffer instanceof Uint8Array
          ? buffer
          : ArrayBuffer.isView(buffer)
            ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
            : new Uint8Array(buffer);
      if (view.byteLength === 0) {
        postWorkerMessage({ id, ok: true, bytesWritten: 0, writeGeneration: diskWriteGeneration });
        return;
      }
      const allZero = isAllZero(view);
      if (allZero && arePagesKnownZero(offset, view.byteLength)) {
        skippedZeroWrites += 1;
        postWorkerMessage({
          id,
          ok: true,
          bytesWritten: view.byteLength,
          writeGeneration: diskWriteGeneration,
          skippedZeroWrite: true,
        });
        return;
      }
      writeOpts.at = offset;
      const bytesWritten = syncHandle.write(view, writeOpts);
      if (bytesWritten !== view.byteLength) {
        if (bytesWritten > view.byteLength || bytesWritten < 0) {
          const signed = bytesWritten | 0;
          const errName = FILE_ERROR_NAMES[signed] ?? "FILE_ERROR_UNKNOWN";
          throw new Error(
            `OpfsBlockWorker write failed at ${offset}: ${errName} (${signed}, raw=${bytesWritten}, expected=${view.byteLength})`,
          );
        }
        throw new Error(
          `OpfsBlockWorker short write at ${offset}: wrote ${bytesWritten} of ${view.byteLength} bytes`,
        );
      }
      if (bytesWritten > 0) {
        if (allZero && bytesWritten === view.byteLength) {
          markKnownZeroPages(offset, bytesWritten);
        } else {
          clearKnownZeroPages(offset, bytesWritten);
        }
        dirtySinceFlush = true;
        if (diskSealed) {
          diskWriteGeneration += 1;
          diskSealed = false;
          metaDirty = true;
        }
      }
      postWorkerMessage({ id, ok: true, bytesWritten, writeGeneration: diskWriteGeneration });
      return;
    }

    if (op === "flush") {
      let didTruncate = false;
      if (Number.isSafeInteger(msg.finalizeTotalBytes) && msg.finalizeTotalBytes > 0 &&
          syncHandle.getSize() !== msg.finalizeTotalBytes) {
        syncHandle.truncate(msg.finalizeTotalBytes);
        didTruncate = true;
      }
      const didFlush = dirtySinceFlush || didTruncate;
      if (didFlush) {
        syncHandle.flush();
        dirtySinceFlush = false;
      }
      if (didFlush || metaDirty) {
        await writeDiskMeta(diskRoot, diskName, fileHandle, diskUid, diskWriteGeneration, diskTotalBytes);
        metaDirty = false;
      }
      postWorkerMessage({
        id,
        ok: true,
        skipped: !didFlush,
        uid: diskUid,
        writeGeneration: diskWriteGeneration,
      });
      return;
    }

    if (op === "get_snapshot_state") {
      postWorkerMessage({
        id,
        ok: true,
        uid: diskUid,
        writeGeneration: diskWriteGeneration,
        totalBytes: diskTotalBytes,
        dirtySinceFlush,
        sealed: diskSealed,
        skippedZeroWrites,
      });
      return;
    }

    if (op === "seal_snapshot") {
      if (dirtySinceFlush) {
        syncHandle.flush();
        dirtySinceFlush = false;
      }
      diskSealed = true;
      await writeDiskMeta(diskRoot, diskName, fileHandle, diskUid, diskWriteGeneration, diskTotalBytes);
      metaDirty = false;
      postWorkerMessage({
        id,
        ok: true,
        uid: diskUid,
        writeGeneration: diskWriteGeneration,
        totalBytes: diskTotalBytes,
      });
      return;
    }

    if (op === "finalizeSeed") {
      const { totalBytes } = msg;
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
        throw new RangeError("OpfsBlockWorker finalizeSeed requires a positive totalBytes");
      }
      let didTruncate = false;
      if (syncHandle.getSize() !== totalBytes) {
        syncHandle.truncate(totalBytes);
        didTruncate = true;
      }
      if (dirtySinceFlush || didTruncate) {
        syncHandle.flush();
        dirtySinceFlush = false;
      }
      postWorkerMessage({ id, ok: true, size: syncHandle.getSize() });
      return;
    }

    if (op === "abortSeed") {
      try {
        if (syncHandle.getSize() > 0) {
          syncHandle.truncate(0);
        }
        syncHandle.flush();
      } finally {
        try {
          syncHandle.close();
        } finally {
          clearWorkerState();
        }
      }
      postWorkerMessage({ id, ok: true });
      return;
    }

    throw new Error(`Unsupported OpfsBlockWorker op: ${op}`);
  } catch (err) {
    try {
      postWorkerMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // ignore postMessage failure during error reporting
    }
  }
}

function drainPendingQueue() {
  while (pendingHead < pendingQueue.length) {
    const nextMsg = pendingQueue[pendingHead];
    pendingQueue[pendingHead] = null;
    pendingHead += 1;
    if (pendingHead >= 32 && pendingHead * 2 >= pendingQueue.length) {
      pendingQueue.copyWithin(0, pendingHead);
      pendingQueue.length -= pendingHead;
      pendingHead = 0;
    }
    const done = handleOpfsWorkerMessage(nextMsg);
    if (done && typeof done.then === "function") {
      done.then(drainPendingQueue, drainPendingQueue);
      return;
    }
  }
  pendingQueue.length = 0;
  pendingHead = 0;
  rpcActive = false;
}

const workerScope = typeof self !== "undefined" ? self : globalThis;
workerScope.onmessage = (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== "object") return;
  if (rpcActive) {
    pendingQueue.push(msg);
    return;
  }
  rpcActive = true;
  const done = handleOpfsWorkerMessage(msg);
  if (done && typeof done.then === "function") {
    done.then(drainPendingQueue, drainPendingQueue);
  } else {
    drainPendingQueue();
  }
};
