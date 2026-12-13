// SPDX-License-Identifier: MIT

const compiledWrappers = new WeakMap<WebAssembly.Global, Map<string, WebAssembly.Module>>();

/** Preserve native Wasm arguments/results while installing the calling DSO.
 * EH restores the previous owner before propagating an exception unchanged.
 * Engine traps belong to the host's fatal-execution boundary.
 */
export function create_dylink_call_wrapper(
  signature: string,
  target: CallableFunction,
  context: WebAssembly.Global,
  owner: number,
): CallableFunction {
  const shape: unknown = JSON.parse(signature);
  const numeric = (value: unknown): value is number[] =>
    Array.isArray(value) &&
    value.every((type) => Number.isInteger(type) && type >= 0x7b && type <= 0x7f);
  if (!Array.isArray(shape) || shape.length !== 2 || !numeric(shape[0]) || !numeric(shape[1]))
    throw new TypeError("unsupported dynamic calling signature");
  if (!Number.isInteger(owner) || owner < 0 || owner > 0xffffffff)
    throw new TypeError("dynamic caller owner exceeds i32");
  const key = `call:${signature}`;
  let cache = compiledWrappers.get(context);
  let compiled = cache?.get(key);
  if (!compiled) {
    const [parameters, results] = shape as [number[], number[]];
    const leb = (value: number) => {
      const bytes: number[] = [];
      do {
        let byte = value & 0x7f;
        value = Math.floor(value / 128);
        if (value) byte |= 0x80;
        bytes.push(byte);
      } while (value);
      return bytes;
    };
    const string = (value: string) => {
      const bytes = [...new TextEncoder().encode(value)];
      return [...leb(bytes.length), ...bytes];
    };
    const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
    const restore = [0x20, ...leb(parameters.length), 0x24, 0];
    const tryTableModule = () => {
      const localsHeader =
        results.length === 0
          ? [1, 1, 0x7f]
          : [1 + results.length, 1, 0x7f, ...results.flatMap((t) => [1, t])];
      const saveResults: number[] = [];
      for (let i = results.length - 1; i >= 0; i--) {
        saveResults.push(0x21, ...leb(parameters.length + 1 + i));
      }
      const loadResults: number[] = [];
      for (let i = 0; i < results.length; i++) {
        loadResults.push(0x20, ...leb(parameters.length + 1 + i));
      }
      const body = [
        ...localsHeader,
        0x23,
        0, // global.get context
        0x21,
        ...leb(parameters.length),
        0x23,
        1, // global.get owner
        0x24,
        0, // global.set context
        0x02,
        0x69, // block (result exnref)
        0x1f,
        0x40,
        1,
        0x03,
        0, // try_table () (catch_all_ref 0)
        ...parameters.flatMap((_, index) => [0x20, ...leb(index)]),
        0x10,
        0, // call target
        ...saveResults,
        ...restore,
        ...loadResults,
        0x0f, // return
        0x0b, // end try_table
        0x00, // unreachable
        0x0b, // end block
        ...restore,
        0x0a, // throw_ref
        0x0b,
      ];
      return new WebAssembly.Module(
        new Uint8Array([
          0,
          97,
          115,
          109,
          1,
          0,
          0,
          0,
          ...section(1, [
            1,
            0x60,
            ...leb(parameters.length),
            ...parameters,
            ...leb(results.length),
            ...results,
          ]),
          ...section(2, [
            3,
            ...string("env"),
            ...string("target"),
            0,
            0,
            ...string("env"),
            ...string("context"),
            3,
            0x7f,
            1,
            ...string("env"),
            ...string("owner"),
            3,
            0x7f,
            0,
          ]),
          ...section(3, [1, 0]),
          ...section(7, [1, ...string("call"), 0, 1]),
          ...section(10, [1, ...leb(body.length), ...body]),
        ]),
      );
    };
    const legacyModule = () => {
      const body = [
        1,
        1,
        0x7f, // One i32 local preserves the previous owner.
        0x23,
        0, // global.get context
        0x21,
        ...leb(parameters.length),
        0x23,
        1, // global.get owner (instance-specific immutable i32)
        0x24,
        0, // global.set context
        0x06,
        1, // try with type 1: no block parameters, original results
        ...parameters.flatMap((_, index) => [0x20, ...leb(index)]),
        0x10,
        0, // call target
        ...restore,
        0x19, // catch_all
        ...restore,
        0x09,
        0, // rethrow the caught exception
        0x0b,
        0x0b,
      ];
      return new WebAssembly.Module(
        new Uint8Array([
          0,
          97,
          115,
          109,
          1,
          0,
          0,
          0,
          ...section(1, [
            2,
            0x60,
            ...leb(parameters.length),
            ...parameters,
            ...leb(results.length),
            ...results,
            0x60,
            0,
            ...leb(results.length),
            ...results,
          ]),
          ...section(2, [
            3,
            ...string("env"),
            ...string("target"),
            0,
            0,
            ...string("env"),
            ...string("context"),
            3,
            0x7f,
            1,
            ...string("env"),
            ...string("owner"),
            3,
            0x7f,
            0,
          ]),
          ...section(3, [1, 0]),
          ...section(7, [1, ...string("call"), 0, 1]),
          ...section(10, [1, ...leb(body.length), ...body]),
        ]),
      );
    };
    try {
      compiled = tryTableModule();
    } catch (error) {
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      compiled = legacyModule();
    }
    if (!cache) {
      cache = new Map();
      compiledWrappers.set(context, cache);
    }
    cache.set(key, compiled);
  }
  const instance = new WebAssembly.Instance(compiled, {
    env: { target, context, owner: owner | 0 },
  });
  return instance.exports.call as CallableFunction;
}

/** Set the DSO which owns the callee and tail-call it without retaining a
 * wrapper frame. An ordinary caller boundary is responsible for restoring its
 * saved owner after the complete tail-call chain returns or throws.
 */
export function create_dylink_tail_call_wrapper(
  signature: string,
  target: CallableFunction,
  context: WebAssembly.Global,
  owner: number,
): CallableFunction {
  const shape: unknown = JSON.parse(signature);
  const numeric = (value: unknown): value is number[] =>
    Array.isArray(value) &&
    value.every((type) => Number.isInteger(type) && type >= 0x7b && type <= 0x7f);
  if (!Array.isArray(shape) || shape.length !== 2 || !numeric(shape[0]) || !numeric(shape[1]))
    throw new TypeError("unsupported dynamic calling signature");
  if (!Number.isInteger(owner) || owner < 0 || owner > 0xffffffff)
    throw new TypeError("dynamic caller owner exceeds i32");
  const key = `tail:${signature}`;
  let cache = compiledWrappers.get(context);
  let compiled = cache?.get(key);
  if (!compiled) {
    const [parameters, results] = shape as [number[], number[]];
    const leb = (value: number) => {
      const bytes: number[] = [];
      do {
        let byte = value & 0x7f;
        value = Math.floor(value / 128);
        if (value) byte |= 0x80;
        bytes.push(byte);
      } while (value);
      return bytes;
    };
    const string = (value: string) => {
      const bytes = [...new TextEncoder().encode(value)];
      return [...leb(bytes.length), ...bytes];
    };
    const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
    const body = [
      0, // No locals: this wrapper must not preserve a caller frame.
      0x23,
      1, // global.get owner (instance-specific immutable i32)
      0x24,
      0, // global.set context
      ...parameters.flatMap((_, index) => [0x20, ...leb(index)]),
      0x12,
      0, // return_call target
      0x0b,
    ];
    const bytes = new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [
        1,
        0x60,
        ...leb(parameters.length),
        ...parameters,
        ...leb(results.length),
        ...results,
      ]),
      ...section(2, [
        3,
        ...string("env"),
        ...string("target"),
        0,
        0,
        ...string("env"),
        ...string("context"),
        3,
        0x7f,
        1,
        ...string("env"),
        ...string("owner"),
        3,
        0x7f,
        0,
      ]),
      ...section(3, [1, 0]),
      ...section(7, [1, ...string("call"), 0, 1]),
      ...section(10, [1, ...leb(body.length), ...body]),
    ]);
    compiled = new WebAssembly.Module(bytes);
    if (!cache) {
      cache = new Map();
      compiledWrappers.set(context, cache);
    }
    cache.set(key, compiled);
  }
  const instance = new WebAssembly.Instance(compiled, {
    env: { target, context, owner: owner | 0 },
  });
  return instance.exports.call as CallableFunction;
}
