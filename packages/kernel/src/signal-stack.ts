// SPDX-License-Identifier: MIT
import {
  HALT_KERNEL,
  wasm_address_from_number,
  wasm_pointer_to_number,
  wasm_size_to_number,
  refresh_memory,
  refresh_memory_range,
  type WasmAddress,
  type WasmAddressType,
} from "./wasm.ts";

import { kernel_frame64, type KernelFrame } from "./kernel-frame.ts";

type KernelEntries = {
  depthNum: number;
  hasDirect: boolean;
  depth: WebAssembly.Global;
  stage: WebAssembly.Global;
  saved: WebAssembly.Global;
  phase: WebAssembly.Global;
  frame?: KernelFrame;
  setFlagBit?: (mask: number, set: number) => void;
  getFlags?: () => number;
  recover?: () => number;
};
const kernel_entries = new WeakMap<WebAssembly.Exports, KernelEntries>();
const user_callback_depth = new WeakMap<WebAssembly.Exports, number>();

function entry_active(state: KernelEntries): boolean {
  // A context query or restore is outside the live syscall, including
  // callbacks caused by re-enabling interrupts during restore.
  return (
    state.depthNum !== 0 ||
    (state.hasDirect && state.stage.value === 1) ||
    ((state.getFlags?.() ?? 0) & 1) !== 0 ||
    state.frame?.stage.value === 1
  );
}

export function user_callback_active(exports: WebAssembly.Exports): boolean {
  return (user_callback_depth.get(exports) ?? 0) !== 0;
}

/** Compiler checkpoints cannot run pending return work inside a live callback. */
export function kernel_entry_active(exports: WebAssembly.Exports): boolean {
  const state = kernel_entries.get(exports);
  return state !== undefined && entry_active(state);
}

function context_bridge(exports: WebAssembly.Exports) {
  const bridge = exports.user_context_v1;
  if (bridge === undefined) return null; // Old kernels retain their old contract.
  if (typeof bridge !== "function" || bridge.length !== 1)
    throw new Error("invalid user context execution ABI");
  return (mode: number): number => {
    const previous: unknown = bridge(mode);
    if (previous !== 0 && previous !== 1) throw new Error("invalid user context execution ABI");
    return previous;
  };
}

/** A direct allocator runs user C while its caller's kernel frame is live.
 * Restore the caller's phase on normal returns and SjLj, never after task exit.
 * No pending return work is run by this private phase-only contract. */
export function call_user_callback<T>(
  exports: WebAssembly.Exports,
  address: WasmAddressType,
  invoke: () => T,
): T {
  const bridge = context_bridge(exports);
  const depth = user_callback_depth.get(exports) ?? 0;
  user_callback_depth.set(exports, depth + 1);
  try {
    if (!bridge) return invoke();
    return call_kernel_entry(exports, address, () => {
      bridge(1);
      return invoke();
    });
  } finally {
    if (depth) user_callback_depth.set(exports, depth);
    else user_callback_depth.delete(exports);
  }
}

/** New libc brackets a plain handler outside an interrupted cancellation point.
 * Older modules retain their direct callback. Never narrow table64 pointers. */
export function call_plain_signal_handler(
  exports: WebAssembly.Exports,
  fn: WasmAddress,
  sig: number,
  legacy: () => unknown,
): unknown {
  const trampoline = exports.__wasm_signal_handler_v2;
  if (trampoline === undefined) return legacy();
  if (typeof trampoline !== "function" || trampoline.length !== 2)
    throw new Error("Invalid plain signal trampoline");
  return trampoline(fn, sig);
}

// Engine import matching validates both mutability and the exact integer type;
// typeof(global.value) alone cannot distinguish an i32 stack from an f64 global.
const probes = Object.fromEntries(
  (["i32", "i64"] as const).map((type) => [
    type,
    new WebAssembly.Module(
      new Uint8Array([
        0,
        97,
        115,
        109,
        1,
        0,
        0,
        0,
        2,
        8,
        1,
        1,
        101,
        1,
        115,
        3,
        type === "i32" ? 0x7f : 0x7e,
        1,
      ]),
    ),
  ]),
) as Record<WasmAddressType, WebAssembly.Module>;
const checked = {
  i32: new WeakMap<WebAssembly.Global, boolean>(),
  i64: new WeakMap<WebAssembly.Global, boolean>(),
};

function stack_global(
  exports: WebAssembly.Exports,
  address: WasmAddressType,
): WebAssembly.Global | null {
  const global = exports.__stack_pointer;
  if (!(global instanceof WebAssembly.Global)) return null;
  let valid = checked[address].get(global);
  if (valid === undefined) {
    try {
      new WebAssembly.Instance(probes[address], { e: { s: global } });
      valid = true;
    } catch {
      valid = false;
    }
    checked[address].set(global, valid);
  }
  return valid ? global : null;
}

function memory_limit(
  memory: WebAssembly.Memory,
  address: WasmAddressType,
  required: number,
): number {
  const length = memory.buffer.byteLength;
  if (required <= length) return length;
  // A remote isolate may have grown shared memory while Chromium retained
  // this isolate's old fixed-length wrapper. Never grow its actual size here.
  try {
    refresh_memory(memory, address);
  } catch {
    /* Invalid/unavailable memory still refuses below. */
  }
  return memory.buffer.byteLength;
}

export function read_signal_stack_pointer(
  exports: WebAssembly.Exports,
  memory: WebAssembly.Memory,
  address: WasmAddressType,
): WasmAddress | null {
  const global = stack_global(exports, address);
  if (!global) return null;
  try {
    const raw = global.value as WasmAddress;
    const offset = wasm_pointer_to_number(raw);
    return offset <= memory_limit(memory, address, offset) ? raw : null;
  } catch {
    return null;
  }
}

/** The kernel samples the live user SP on syscall entry. Cache only the
 * destination view. Exec can replace the source instance and either memory
 * can grow independently, including on a different Worker. */
export function create_signal_stack_writer(kernel: WebAssembly.Memory, width: WasmAddressType) {
  const size = width === "i64" ? 8 : 4;
  let view: DataView | undefined;
  return (
    user: WebAssembly.Exports,
    memory: WebAssembly.Memory,
    address: WasmAddressType,
    to: WasmAddress,
  ): number => {
    const raw = read_signal_stack_pointer(user, memory, address);
    if (raw === null) return -95;
    // read_signal_stack_pointer has already checked the full unsigned value.
    const sp = typeof raw === "number" ? raw >>> 0 : raw;
    if (width === "i32" && sp > 0xffffffff) return -75;
    try {
      const offset = wasm_pointer_to_number(to);
      let buffer = kernel.buffer;
      if (offset > buffer.byteLength - size) {
        refresh_memory_range(kernel, to, size);
        buffer = kernel.buffer;
        if (offset > buffer.byteLength - size) return -14;
      }
      if (view?.buffer !== buffer) view = new DataView(buffer);
      if (width === "i64") view.setBigUint64(offset, BigInt(sp), true);
      else view.setUint32(offset, Number(sp), true);
      return 0;
    } catch {
      return -14;
    }
  };
}

export function call_kernel_entry<T>(
  exports: WebAssembly.Exports,
  address: WasmAddressType,
  invoke: () => T,
  leaf = false,
): T {
  return bind_kernel_entry(exports, address)(invoke, leaf);
}

/** Protect the Wasm register relay, after the pre-call checkpoint and inside
 * any fork continuation. Nested calls still use the full IRQ-aware guard. */
export function bind_kernel_syscall64(
  exports: WebAssembly.Exports,
  invoke: () => void,
): () => void {
  const enter = bind_kernel_entry(exports, "i64");
  const slow = () => enter(invoke);
  const stack = stack_global(exports, "i64");
  const context = exports.user_context_v1;
  if (!stack || typeof context !== "function") return slow;

  const state = kernel_entries.get(exports)!;
  const restore = context_bridge(exports)!;
  const frame = kernel_frame64(stack, context, invoke);
  return () => {
    if (state.depthNum || (state.hasDirect && state.stage.value) || state.frame) return slow();
    state.frame = frame;
    try {
      frame.run();
    } catch (error) {
      const stage = frame.stage.value;
      // A query failed before entry (0), a syscall unwound (1), or the
      // restore itself failed (2). Never repeat a failed restore or enter a
      // task that has already handed its CPU away.
      if (stage !== 0) stack.value = frame.saved.value;
      frame.stage.value = 0;
      if (stage === 1 && error !== HALT_KERNEL) {
        try {
          restore(frame.phase.value);
        } catch (failure) {
          stack.value = frame.saved.value;
          throw failure;
        }
      }
      throw error;
    } finally {
      state.frame = undefined;
    }
  };
}

/** Bind only the fixed exports of this kernel instance. All user instances
 * and nested callbacks on the same kernel share its current entry depth. */
export function bind_kernel_entry(exports: WebAssembly.Exports, address: WasmAddressType) {
  const global = stack_global(exports, address);
  const bridge = context_bridge(exports);
  let existing = kernel_entries.get(exports);
  if (!existing) {
    const setFlagBit =
      typeof exports.direct_syscall_set_flag_bit_v1 === "function"
        ? (exports.direct_syscall_set_flag_bit_v1 as (mask: number, set: number) => void)
        : undefined;
    const getFlags =
      typeof exports.direct_syscall_get_flags_v1 === "function"
        ? (exports.direct_syscall_get_flags_v1 as () => number)
        : undefined;
    const recover =
      typeof exports.direct_syscall_recover_v1 === "function"
        ? (exports.direct_syscall_recover_v1 as () => number)
        : undefined;
    existing = {
      depthNum: 0,
      hasDirect: false,
      depth: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
      stage: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
      saved: new WebAssembly.Global({ value: "i64", mutable: true }, 0n),
      phase: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
      setFlagBit,
      getFlags,
      recover,
    };
    kernel_entries.set(exports, existing);
  }
  const state = existing;
  return function enter<T>(invoke: () => T, leaf = false): T {
    // Engine exceptions unwind Wasm call frames. Save the live C stack on
    // every entry so a non-local return can restore its kernel caller.
    const saved = global?.value;
    const depth = state.depthNum;
    // The syscall entry performs its own generic transition; leaf execution
    // exports do not. Both need exception restoration to the live caller.
    const phase = bridge?.(2);
    const nested = entry_active(state);
    const save_irq = nested ? exports.callback_irq_save_v1 : undefined;
    const restore_irq = nested ? exports.callback_irq_restore_v1 : undefined;
    let irq: number | undefined;
    if (nested && typeof save_irq === "function" && typeof restore_irq === "function") {
      const flags: unknown = save_irq();
      if (flags !== 0 && flags !== 1) throw new Error("invalid callback IRQ execution ABI");
      irq = flags;
    }
    let exited = false;
    state.depthNum = depth + 1;
    if (state.hasDirect && depth === 0) state.depth.value = 1;
    if (depth === 0) state.setFlagBit?.(4, 1);
    try {
      if (leaf) bridge?.(0);
      return invoke();
    } catch (error) {
      exited = error === HALT_KERNEL;
      if (global) global.value = saved;
      throw error;
    } finally {
      state.depthNum = depth;
      if (state.hasDirect && depth === 0) state.depth.value = 0;
      if (depth === 0) state.setFlagBit?.(4, 0);
      // A non-local user jump may resume inside the allocator. Restore its
      // live kernel caller, but never enter C after do_exit handed the CPU away.
      if (!exited) {
        try {
          if (phase !== undefined) bridge!(phase);
          if (irq !== undefined && typeof restore_irq === "function") restore_irq(irq);
        } catch (error) {
          if (global) global.value = saved;
          throw error;
        }
      }
    }
  };
}

/** Retire one signal frame before a non-local exception reaches its catchpad.
 * A task which exited already handed its CPU away; it must not re-enter C. */
export function call_signal_callback<T>(invoke: () => T, cleanup: () => void, halt: unknown): T {
  let exited = false;
  try {
    return invoke();
  } catch (error) {
    exited = error === halt;
    throw error;
  } finally {
    if (!exited) cleanup();
  }
}

/** Version 1 flags: bit 0 selects siginfo (owned by the caller), bit 1 switches
 * the C linear stack. Never translate an engine exception into a Linux errno:
 * SjLj must unwind to the compiler's original catchpad. */
export function call_on_signal_stack(
  exports: WebAssembly.Exports,
  memory: WebAssembly.Memory,
  address: WasmAddressType,
  sp: WasmAddress,
  base: WasmAddress,
  size: WasmAddress,
  flags: number,
  invoke: () => number,
): number {
  if (flags & ~3) return -22;
  if (!(flags & 2)) return invoke(); // Old modules retain ordinary callbacks.
  const global = stack_global(exports, address);
  if (!global) return -95;
  let top: number;
  try {
    top = wasm_pointer_to_number(sp);
    const start = wasm_pointer_to_number(base),
      length = wasm_size_to_number(size);
    const end = start + length;
    if (!Number.isSafeInteger(end)) return -14;
    const available = memory_limit(memory, address, end);
    if (
      !start ||
      !length ||
      length > available ||
      start > available - length ||
      top <= start ||
      top > start + length ||
      top % 16 !== 0
    )
      return -14;
  } catch {
    return -14;
  }
  const saved = global.value;
  global.value = wasm_address_from_number(top, address);
  try {
    return invoke();
  } finally {
    // Restore this instance, never a replacement image installed by exec.
    // A non-local exit's enclosing compiler catchpad restores its own SP next.
    global.value = saved;
  }
}

export type DirectKernelFrame64 = {
  stack: WebAssembly.Global;
  restore: (phase: number) => number;
  depth: WebAssembly.Global;
  stage: WebAssembly.Global;
  saved: WebAssembly.Global;
};

/** Shared Wasm globals protecting direct top-level wasm64 syscalls without JS. */
export function direct_kernel_frame64(exports: WebAssembly.Exports): DirectKernelFrame64 | null {
  bind_kernel_entry(exports, "i64");
  const stack = stack_global(exports, "i64");
  const restore = context_bridge(exports);
  if (!stack || !restore) return null;
  restore(2);
  const state = kernel_entries.get(exports)!;
  state.hasDirect = true;
  state.depth.value = state.depthNum;
  state.phase.value = 1;
  return {
    stack,
    restore,
    depth: state.depth,
    stage: state.stage,
    saved: state.saved,
  };
}

/** Recover a kernel frame when a genuine Wasm trap (such as HALT_USER)
 * bypasses try_table and unwinds straight to the worker's JS boundary. */
export function recover_unwound_kernel_frame(exports: WebAssembly.Exports, error: unknown): void {
  const state = kernel_entries.get(exports);
  if (!state) return;
  if (state.recover && state.recover() !== 0) {
    if (error !== HALT_KERNEL) {
      const stack = stack_global(exports, "i64");
      const saved = stack?.value;
      try {
        context_bridge(exports)?.(1);
      } catch (failure) {
        if (stack && saved !== undefined) stack.value = saved;
        throw failure;
      }
    }
    return;
  }
  if (state.stage.value === 0) return;
  const stage = state.stage.value as number;
  const stack = stack_global(exports, "i64");
  if (stack && stage !== 0) stack.value = state.saved.value;
  state.stage.value = 0;
  if (stage === 1 && error !== HALT_KERNEL) {
    try {
      context_bridge(exports)?.(state.phase.value as number);
    } catch (failure) {
      if (stack) stack.value = state.saved.value;
      throw failure;
    }
  }
}
