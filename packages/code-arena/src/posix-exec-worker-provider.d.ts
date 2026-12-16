// SPDX-License-Identifier: MIT

export declare const POSIX_EXEC_IMPORT_NAMESPACE: string;
export declare const POSIX_EXEC_SYSCALL_NUMBERS: readonly number[];
export declare const workerImportFunctions: readonly never[];

export interface PosixExecWorkerProviderOptions {
  maxSlots?: number;
  lookupTableCapacity?: number;
  maxLoadFactor?: number;
  cacheMaxEntries?: number;
  allowWxe?: boolean;
  inlineFastCheck?: boolean;
  splitSlowPath?: boolean;
  useMissHandler?: boolean;
}

export interface PosixExecWorkerTransformMeta {
  missHandlerSlot: number;
  exportedTableName: string | null;
  table0InitialSize: number;
  isTable64: boolean;
}

export interface PosixExecWorkerProvider {
  transformModule(
    bytes: Uint8Array,
    options?: { dynamic?: boolean; address?: "i32" | "i64" },
  ): { wasmBytes: Uint8Array; execSab: SharedArrayBuffer; meta: PosixExecWorkerTransformMeta };
  createInstance(options: {
    memory: WebAssembly.Memory;
    address: "i32" | "i64";
    getMainInstance?: () => WebAssembly.Instance;
    getTailTable?: () => WebAssembly.Table | null;
    transformMeta?: PosixExecWorkerTransformMeta;
    sharedExecSab?: SharedArrayBuffer | null;
  }): {
    syscallNumbers: readonly number[];
    imports: WebAssembly.Imports;
    onInstantiated(mainInstance: WebAssembly.Instance): void;
    resolveTableFunction(fnPtr: bigint | number): CallableFunction | null;
    beforeSyscall(
      nr: number,
      a0: bigint,
      a1: bigint,
      a2: bigint,
      a3: bigint,
      a4: bigint,
      a5: bigint,
    ): { returnValue?: bigint; args?: readonly [bigint, bigint, bigint, bigint, bigint, bigint] } | undefined;
    onSyscall(
      nr: number,
      a0: bigint,
      a1: bigint,
      a2: bigint,
      result: bigint,
      a3?: bigint,
      a4?: bigint,
    ): bigint | undefined;
    retire(): void;
  };
}

export declare function createPosixExecWorkerProvider(
  options?: PosixExecWorkerProviderOptions,
): PosixExecWorkerProvider;

export declare const createWorkerImportProvider: typeof createPosixExecWorkerProvider;
