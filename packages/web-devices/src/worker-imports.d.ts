// SPDX-License-Identifier: MIT

export interface WebDevicesWorkerImportOptions {
  enableDisplay?: boolean;
  enableAudio?: boolean;
  enableGpu?: boolean;
  sharedInputRing?: SharedArrayBuffer | ArrayBuffer;
  sharedClipboardBuffer?: SharedArrayBuffer | ArrayBuffer;
  sharedAudioRegistrySab?: SharedArrayBuffer;
  gpuDetail?: string;
}

export interface WorkerImportFunctionSignature {
  module: string;
  name: string;
  parameters: readonly number[];
  results: readonly number[];
}

export interface WebDevicesWorkerImportProvider {
  createInstance(options: {
    module: WebAssembly.Module;
    memory: WebAssembly.Memory;
    address: "i32" | "i64";
    getMainInstance(): WebAssembly.Instance;
    emit(message: unknown, transfer?: Transferable[]): void;
  }): {
    imports: WebAssembly.Imports;
    hostFunctions: ReadonlyMap<string, ReadonlyMap<string, CallableFunction>>;
    retire(): void;
  };
  close(): void;
}

export declare const workerImportFunctions: readonly WorkerImportFunctionSignature[];

export declare function createWorkerImportProvider(
  options?: WebDevicesWorkerImportOptions,
  emit?: (message: unknown, transfer?: Transferable[]) => void,
): WebDevicesWorkerImportProvider;
