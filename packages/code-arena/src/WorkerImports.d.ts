// SPDX-License-Identifier: MIT

export interface WorkerImportFunctionSignature {
  module: string;
  name: string;
  parameters: readonly number[];
  results: readonly number[];
}

export interface CodeArenaWorkerImportOptions {
  /** Import module names admitted by this embedding. Defaults to the public ABI. */
  namespaces?: readonly string[];
  helperNames?: readonly string[];
  maxSlots?: number;
  maxBytes?: number;
  maxArenas?: number;
  codeCache?: {
    dbName?: string;
    abiKey?: string;
    maxEntries?: number;
    maxTotalBytes?: number;
  };
}

export interface CodeArenaWorkerImportProvider {
  createInstance(options: {
    module: WebAssembly.Module;
    memory: WebAssembly.Memory;
    address: "i32" | "i64";
    getMainInstance(): WebAssembly.Instance;
    emit(message: unknown, transfer?: Transferable[]): void;
  }): {
    imports?: WebAssembly.Imports;
    hostFunctions?: ReadonlyMap<string, ReadonlyMap<string, CallableFunction>>;
    retire?(): void;
  };
  /** Synchronously release Worker resources and emit final messages. */
  close(): void;
}

export const workerImportFunctions: readonly WorkerImportFunctionSignature[];
export function createWorkerImportProvider(
  options?: CodeArenaWorkerImportOptions,
  emit?: (message: unknown, transfer?: Transferable[]) => void,
): CodeArenaWorkerImportProvider;
