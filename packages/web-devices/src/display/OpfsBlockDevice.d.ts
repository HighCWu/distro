// SPDX-License-Identifier: MIT

export type OpfsBlockDeviceBackend =
  | "worker-sync-access-handle"
  | "sync-access-handle"
  | "writable-stream";

export interface OpfsSnapshotSyncState {
  uid: string;
  writeGeneration: number;
  capacity: number;
  dirtySinceFlush: boolean;
  sealed: boolean;
}

export interface OpfsSnapshotState extends OpfsSnapshotSyncState {
  zeroPageReadHits: number;
  skippedZeroWrites: number;
}

export interface OpfsSnapshotRecord {
  uid: string;
  writeGeneration: number;
  totalBytes: number;
}

export interface OpfsBlockDeviceStats {
  name: string;
  uid: string;
  writeGeneration: number;
  sealed: boolean;
  capacity: number;
  sectorSize: number;
  pageSize: number;
  maxCachedBytes: number;
  backend: OpfsBlockDeviceBackend;
  seededFromInitial: boolean;
  seedSkippedZeroChunks: number;
  closed: boolean;
  cachedPages: number;
  dirtyPageCount: number;
  dirtySectorCount: number;
  evictions: number;
  cacheHits: number;
  cacheMisses: number;
  mruPageHits: number;
  readAheadHits: number;
  zeroPageReadHits: number;
  skippedZeroWrites: number;
  coalescedWrites: number;
  batchedReads: number;
  reads: number;
  writes: number;
  flushes: number;
  skippedFlushes: number;
  dirtySinceFlush: boolean;
  bytesRead: number;
  bytesWritten: number;
}

export interface OpfsBlockDevice {
  readonly capacity: number;
  read(offset: number, target: Uint8Array): number | Promise<number>;
  write(offset: number, source: Uint8Array): number | Promise<number>;
  writeZeroes(offset: number, length: number): number | Promise<number>;
  flush(): Promise<void>;
  getSnapshotState(): OpfsSnapshotSyncState;
  getSnapshotStateAsync(): Promise<OpfsSnapshotState>;
  sealSnapshot(): Promise<{ uid: string; writeGeneration: number }>;
  verifySnapshotState(record: OpfsSnapshotRecord | null | undefined): boolean;
  close(): Promise<void>;
  getStats(): OpfsBlockDeviceStats;
}

export interface OpfsFileHandleLike {
  getFile(): Promise<{
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    slice?: (start?: number, end?: number) => { arrayBuffer(): Promise<ArrayBuffer> };
  }>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<{
    truncate?: (size: number) => Promise<void>;
    write(data: Uint8Array | { type: "write"; position: number; data: Uint8Array }): Promise<void>;
    close(): Promise<void>;
  }>;
  createSyncAccessHandle?: () => Promise<{
    getSize(): number;
    truncate(newSize: number): void;
    read(buffer: Uint8Array, options?: { at?: number }): number;
    write(buffer: Uint8Array, options?: { at?: number }): number;
    flush(): void;
    close(): void;
  }>;
}

export interface OpfsStorageRootLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
}

export function createOpfsBlockDevice(options?: {
  name?: string;
  capacity?: number;
  initialImage?: Uint8Array | ArrayBuffer | null;
  seedChunkReader?: ((offset: number, length: number) => Promise<Uint8Array> | Uint8Array) | null;
  storageRoot?: OpfsStorageRootLike | null;
  workerUrl?: string | URL | null;
  sectorSize?: number;
  pageSize?: number;
  maxCachedBytes?: number;
  reset?: boolean;
  uid?: string | null;
  writeGeneration?: number;
  assumeZeroInit?: boolean;
}): Promise<OpfsBlockDevice>;
