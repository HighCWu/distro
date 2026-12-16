// SPDX-License-Identifier: MIT

export interface WorkerImportProviderDescriptor {
  /** Stable name used to scope messages emitted by this provider. */
  id: string;
  /** ESM URL loaded inside each kernel Worker. */
  module: string;
  /** Structured-cloneable provider configuration. */
  options?: unknown;
}

/** Wasm value type codes used by the function-import admission probe. */
export type WorkerImportValueType = 0x7f | 0x7e | 0x7d | 0x7c | 0x7b | 0x70 | 0x6f;

export interface WorkerImportFunctionSignature {
  module: string;
  name: string;
  parameters: readonly WorkerImportValueType[];
  results: readonly WorkerImportValueType[];
}

export interface WorkerImportInstanceOptions {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  address: "i32" | "i64";
  getMainInstance(): WebAssembly.Instance;
  getTailTable?(): WebAssembly.Table | null;
  transformMeta?: unknown;
  sharedExecSab?: SharedArrayBuffer | null;
  emit(message: unknown, transfer?: Transferable[]): void;
}

export interface WorkerImportInstance {
  /** Namespaces merged into the userspace WebAssembly import object. */
  imports?: WebAssembly.Imports;
  /** Host functions made available to later dynamic libraries. */
  hostFunctions?: ReadonlyMap<string, ReadonlyMap<string, CallableFunction>>;
  /** Called immediately after WebAssembly.Instance creation before guest execution. */
  onInstantiated?(instance: WebAssembly.Instance): void;
  /** Optional resolver for raw memory addresses or dynamic slots in host callbacks. */
  resolveTableFunction?(fn: bigint | number): CallableFunction | null;
  /** Optional allowlist of Linux syscall numbers hooked by this provider.
   * When every hooking provider declares `syscallNumbers`, the kernel installs
   * a cached Wasm->Wasm pre-filter so all other syscalls bypass JS completely. */
  syscallNumbers?: readonly number[];
  /** Optional pre-syscall hook; may rewrite arguments or short-circuit with returnValue. */
  beforeSyscall?(
    nr: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    arg3: bigint,
    arg4: bigint,
    arg5: bigint,
  ): { returnValue?: bigint; args?: readonly [bigint, bigint, bigint, bigint, bigint, bigint] } | void;
  /** Optional post-syscall hook for opted-in Worker import providers.
   * Returning a bigint overrides the syscall return value. */
  onSyscall?(
    nr: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    result: bigint,
    arg3?: bigint,
    arg4?: bigint,
    arg5?: bigint,
  ): bigint | void;
  /** Retire resources bound to this userspace module instance. */
  retire?(): void;
}

export interface WorkerImportProvider {
  /** Optional Wasm module binary transform executed at compile_end before instantiation. */
  transformModule?(
    bytes: Uint8Array,
    options: { dynamic: boolean; address: "i32" | "i64" },
  ): Uint8Array | { wasmBytes: Uint8Array; execSab?: SharedArrayBuffer; meta?: unknown };
  createInstance(options: WorkerImportInstanceOptions): WorkerImportInstance;
  /** Synchronously release Worker resources and emit final messages before Worker exit. */
  close?(): void;
}

export interface LoadedWorkerImportProvider {
  id: string;
  functionImports: readonly WorkerImportFunctionSignature[];
  provider: WorkerImportProvider;
}

export type WorkerImportProviderFactory = (
  options: unknown,
  emit: (message: unknown, transfer?: Transferable[]) => void,
) => WorkerImportProvider | Promise<WorkerImportProvider>;

function validateSignatures(value: unknown, providerId: string): WorkerImportFunctionSignature[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new TypeError(`Worker import provider ${providerId} has invalid signatures`);
  const seen = new Set<string>();
  const result: WorkerImportFunctionSignature[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.module !== "string" ||
      !item.module ||
      typeof item.name !== "string" ||
      !item.name ||
      !Array.isArray(item.parameters) ||
      !Array.isArray(item.results) ||
      !item.parameters.every(isValueType) ||
      !item.results.every(isValueType)
    )
      throw new TypeError(`Worker import provider ${providerId} has an invalid function signature`);
    const key = `${item.module}\0${item.name}`;
    if (seen.has(key))
      throw new TypeError(
        `Worker import provider ${providerId} repeats ${item.module}.${item.name}`,
      );
    seen.add(key);
    result.push({
      module: item.module,
      name: item.name,
      parameters: [...item.parameters],
      results: [...item.results],
    });
  }
  return result;
}

function isValueType(value: unknown): value is WorkerImportValueType {
  return (
    value === 0x7f ||
    value === 0x7e ||
    value === 0x7d ||
    value === 0x7c ||
    value === 0x7b ||
    value === 0x70 ||
    value === 0x6f
  );
}

/** Load explicitly requested Worker import providers. Empty configuration has
 * no import or startup side effects. */
export async function loadWorkerImportProviders(
  descriptors: readonly WorkerImportProviderDescriptor[] | undefined,
  emit: (provider: string, message: unknown, transfer?: Transferable[]) => void,
): Promise<LoadedWorkerImportProvider[]> {
  if (!descriptors?.length) return [];
  const ids = new Set<string>();
  const functions = new Set<string>();
  const loaded: LoadedWorkerImportProvider[] = [];
  try {
    for (const descriptor of descriptors) {
      if (
        !descriptor ||
        typeof descriptor.id !== "string" ||
        !descriptor.id.trim() ||
        descriptor.id.length > 128 ||
        ids.has(descriptor.id) ||
        typeof descriptor.module !== "string" ||
        !descriptor.module.trim()
      )
        throw new TypeError("invalid or duplicate Worker import provider descriptor");
      ids.add(descriptor.id);
      const loadedModule = (await import(descriptor.module)) as {
        workerImportFunctions?: unknown;
        createWorkerImportProvider?: unknown;
      };
      if (typeof loadedModule.createWorkerImportProvider !== "function")
        throw new TypeError(
          `Worker import provider ${descriptor.id} does not export createWorkerImportProvider`,
        );
      const signatures = validateSignatures(loadedModule.workerImportFunctions, descriptor.id);
      for (const signature of signatures) {
        const key = `${signature.module}\0${signature.name}`;
        if (functions.has(key))
          throw new TypeError(
            `Worker import function ${signature.module}.${signature.name} has multiple providers`,
          );
        functions.add(key);
      }
      const factory = loadedModule.createWorkerImportProvider as WorkerImportProviderFactory;
      const provider = await factory(descriptor.options, (message, transfer) =>
        emit(descriptor.id, message, transfer),
      );
      if (!provider || typeof provider.createInstance !== "function")
        throw new TypeError(`Worker import provider ${descriptor.id} returned an invalid provider`);
      loaded.push({ id: descriptor.id, functionImports: signatures, provider });
    }
    return loaded;
  } catch (error) {
    await Promise.allSettled(loaded.map(({ provider }) => provider.close?.()));
    throw error;
  }
}
