// SPDX-License-Identifier: MIT

export declare const MAX_HTTP_COW_DISK_BYTES: number;

export interface HttpCowBlockDeviceStats {
  backend: "http-cow";
  capacity: number;
  sectorSize: number;
  pageSize: number;
  maxCleanBytes: number;
  closed: boolean;
  cleanPages: number;
  cleanBytes: number;
  dirtyPages: number;
  zeroPages: number;
  inFlightCount: number;
  cacheHits: number;
  cacheMisses: number;
  dirtyHits: number;
  zeroPageReadHits: number;
  skippedZeroWrites: number;
  coalescedFetches: number;
  evictions: number;
  fetches: number;
  fetchedBytes: number;
  reads: number;
  writes: number;
  flushes: number;
  bytesRead: number;
  bytesWritten: number;
}

export interface HttpCowBlockDevice {
  readonly capacity: number;
  read(offset: number, target: Uint8Array | ArrayBufferView | ArrayBuffer): Promise<number>;
  write(offset: number, source: Uint8Array | ArrayBufferView | ArrayBuffer): Promise<number>;
  writeZeroes(offset: number, length: number): Promise<number>;
  flush(): Promise<void>;
  close(): Promise<void>;
  getStats(): HttpCowBlockDeviceStats;
}

export function createHttpCowBlockDevice(options: {
  capacity: number;
  fetchChunk: (offset: number, length: number) => Promise<Uint8Array | ArrayBufferView | ArrayBuffer>;
  sectorSize?: number;
  pageSize?: number;
  maxCleanBytes?: number;
}): HttpCowBlockDevice;
