// SPDX-License-Identifier: MIT

let checkpoint_module: WebAssembly.Module | undefined;

function compile_checkpoint() {
  // (import "e" "f" (func $step (result i32)))
  // (import "e" "g" (global $joined (mut i32)))
  // (func (export "run") (result i32)
  //   (if (result i32) (global.get $joined) (then (call $step)) (else (i32.const 0))))
  const imports = [2, 1, 101, 1, 102, 0, 0, 1, 101, 1, 103, 3, 0x7f, 1];
  const run = [0, 0x23, 0, 0x04, 0x7f, 0x10, 0, 0x05, 0x41, 0, 0x0b, 0x0b];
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
      1,
      5,
      1,
      0x60,
      0,
      1,
      0x7f,
      2,
      imports.length,
      ...imports,
      3,
      2,
      1,
      0,
      7,
      7,
      1,
      3,
      114,
      117,
      110,
      0,
      1,
      10,
      run.length + 2,
      1,
      run.length,
      ...run,
    ]),
  );
}

// Only the owning Worker installs or retires its token. Other Workers can
// publish at any time *after* admission, so an empty queue never disarms the
// import. Keep the same import through first clone, replacement and exec.
export class WorkerCheckpoint<T extends object> {
  #membership: T | null = null;
  readonly #joined = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
  #hint?: (delta: number) => void;
  #directFlagHook?: (joined: boolean) => void;

  get membership(): T | null {
    return this.#membership;
  }

  get joinedGlobal(): WebAssembly.Global {
    return this.#joined;
  }

  setHint(hint: ((delta: number) => void) | undefined): void {
    this.#hint = hint;
    if (this.#membership !== null) hint?.(1);
  }

  setDirectFlagHook(hook: ((joined: boolean) => void) | undefined): void {
    this.#directFlagHook = hook;
    hook?.(this.#membership !== null);
  }

  set membership(token: T | null) {
    const wasJoined = this.#membership !== null;
    const isJoined = token !== null;
    this.#joined.value = isJoined ? 1 : 0;
    this.#directFlagHook?.(isJoined);
    this.#membership = token;
    if (wasJoined !== isJoined) this.#hint?.(isJoined ? 1 : -1);
  }

  bind(step: () => number): () => number {
    checkpoint_module ??= compile_checkpoint();
    const instance = new WebAssembly.Instance(checkpoint_module, {
      e: { f: step, g: this.#joined },
    });
    return instance.exports.run as () => number;
  }
}
