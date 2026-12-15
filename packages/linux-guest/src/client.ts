// The public API, composed entirely from the syscall table.
// Every operation here reads like the C it replaces; errno-based control
// flow catches SystemError, because exceptions are the errno channel.

import type { VsockDevice } from "@wasys-dev/kernel";
import { AT, DT, E, O, parse_dirents, SystemError } from "./abi.ts";
import { GuestSession, type AgentAbi } from "./conn.ts";
import {
  CHUNK,
  fchmodat,
  fchownat,
  fstatat64,
  fstat64,
  ftruncate64,
  getdents64,
  getpid,
  type GuestFd,
  mkdirat,
  mount,
  openat,
  read,
  readlinkat,
  renameat,
  spawn,
  symlinkat,
  unlinkat,
  umount2,
  write,
} from "./syscalls.ts";
import {
  type DirEntry,
  type FileInfo,
  FsFile,
  type MkdirOptions,
  openFlags,
  type OpenOptions,
  statToInfo,
  type WriteFileOptions,
} from "./file.ts";
import { ChildProcess, type StdinMode } from "./process.ts";

/** Data that can be written to a guest file: bytes, a `Blob`, or a stream of bytes. */
export type FileData = Uint8Array | Blob | ReadableStream<Uint8Array>;

export interface ExecOptions {
  /** Working directory for the process. Defaults to `/tmp`. */
  cwd?: string;
  /**
   * Environment for the process, merged over the defaults of
   * `PATH=/bin:/usr/bin:/sbin:/usr/sbin`, `HOME=/root`, and
   * `TMPDIR=/tmp`. Only the variables being changed need to be set.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * Defaults to "buffered" for compatibility with feeding stdin before reading
   * output. "streaming" awaits native pipe writes, so pipeTo/awaited writes
   * apply backpressure without an additional unbounded host input queue.
   * Drain both outputs concurrently. Cancel blocked native writes using the
   * exec signal or child.close(); writer.abort() alone waits for a pending
   * Web Streams sink write. Ignoring write promises can still queue input.
   */
  stdinMode?: StdinMode;
  /**
   * Aborting kills the process, and `status` rejects with the abort reason.
   * If waiting for a process slot, aborting rejects exec without spawning.
   *
   * @example Give a command a time budget
   * ```ts
   * const process = await guest.exec(["sleep", "30"], {
   *   signal: AbortSignal.timeout(1000),
   * });
   * try {
   *   await process.status;
   * } catch {
   *   console.log("the command ran out of time");
   * }
   * ```
   */
  signal?: AbortSignal;
}

/**
 * File operations in the guest, available as `guest.fs`.
 *
 * Paths are guest paths. The packaged root image mounts writable space at
 * `/tmp`; the system directories are read-only. A failed
 * operation rejects with a `SystemError` carrying the errno code — for
 * example `"ENOENT"` when a path does not exist.
 */
export interface FileSystem {
  /** Reads the whole file into memory. */
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  /** Reads the whole file as UTF-8 text. Throws on invalid UTF-8. */
  readTextFile(path: string, options?: { signal?: AbortSignal }): Promise<string>;
  /**
   * Writes data to a file, creating or truncating it by default. Accepts
   * bytes, a `Blob`, or a `ReadableStream` — streaming is the way to move
   * large data into the guest without buffering it all on the host.
   * Byte buffers and stream chunks must be `Uint8Array`; use writeTextFile
   * for text. A malformed later chunk rejects but does not roll back prior writes.
   *
   * @example Copy a download straight into the guest
   * ```ts
   * const response = await fetch("https://example.com/big.tar.gz");
   * await guest.fs.writeFile("/tmp/big.tar.gz", response.body!);
   * ```
   */
  writeFile(path: string, data: FileData, options?: WriteFileOptions): Promise<void>;
  /** Writes text, or a stream of text, as UTF-8. */
  writeTextFile(
    path: string,
    data: string | ReadableStream<string>,
    options?: WriteFileOptions,
  ): Promise<void>;
  /**
   * Iterates the entries of a directory.
   *
   * @example List a directory
   * ```ts
   * for await (const entry of guest.fs.readDir("/bin")) {
   *   if (entry.isFile) console.log(entry.name);
   * }
   * ```
   */
  readDir(path: string): AsyncIterable<DirEntry>;
  /**
   * Returns the file's metadata, following symlinks. Rejects with a
   * `SystemError` whose code is `"ENOENT"` if the path does not exist.
   *
   * @example Check whether a path exists
   * ```ts
   * try {
   *   await guest.fs.stat("/tmp/maybe");
   *   console.log("it exists");
   * } catch (error) {
   *   if (error instanceof SystemError && error.code === "ENOENT") {
   *     console.log("it does not");
   *   } else {
   *     throw error;
   *   }
   * }
   * ```
   */
  stat(path: string): Promise<FileInfo>;
  /** Like `stat`, but does not follow the final symlink. */
  lstat(path: string): Promise<FileInfo>;
  /**
   * Creates a directory. With `recursive: true`, creates missing parents
   * and does not fail if the directory already exists.
   */
  mkdir(path: string, options?: MkdirOptions): Promise<void>;
  /**
   * Removes a file or an empty directory. With `recursive: true`, removes a
   * directory and everything in it.
   */
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  /** Renames or moves a file or directory. */
  rename(from: string, to: string): Promise<void>;
  /** Copies a file's contents. */
  copyFile(from: string, to: string): Promise<void>;
  /** Resolves symlinks and returns the canonical path. */
  realPath(path: string): Promise<string>;
  /** Returns the target of a symlink. */
  readLink(path: string): Promise<string>;
  /** Creates a symlink at `path` pointing at `target`. */
  symlink(target: string, path: string): Promise<void>;
  /** Changes a file's permission bits. */
  chmod(path: string, mode: number): Promise<void>;
  /** Changes a file's owner and group. */
  chown(path: string, uid: number, gid: number): Promise<void>;
  /** Truncates a file to `length` bytes, defaulting to empty. */
  truncate(path: string, length?: number): Promise<void>;
  /**
   * Opens a file for incremental or random-access I/O. The whole-file
   * methods above are simpler when you do not need either.
   * SDK file descriptors are close-on-exec; `exec`/`run` do not inherit them.
   *
   * @example Read and write at arbitrary offsets
   * ```ts
   * await using file = await guest.fs.open("/tmp/data.bin", {
   *   read: true,
   *   write: true,
   *   create: true,
   * });
   * await file.write(new Uint8Array([1, 2, 3]));
   * await file.seek(0, SeekMode.Start);
   * const buffer = new Uint8Array(3);
   * await file.read(buffer);
   * console.log(buffer); // [1, 2, 3]
   * ```
   */
  open(path: string, options?: OpenOptions): Promise<FsFile>;
}

/**
 * Runs a program in the guest and resolves to the running process.
 *
 * Takes an argv array rather than a command string: the array is the argv
 * the program receives, exactly as `execve` would see it, with no shell in
 * between to quote, split, or expand. An argument containing spaces is one
 * element. The first element is looked up on the guest's `PATH`; if the
 * program does not exist, the promise rejects with a `SystemError` whose
 * code is `"ENOENT"`.
 *
 * A guest runs a bounded number of processes at once — currently eight —
 * and further calls wait for a slot rather than failing.
 *
 * @example Run a command and collect its output
 * ```ts
 * const process = await guest.exec(["uname", "-a"]);
 * console.log(await new Response(process.stdout).text());
 * ```
 *
 * @example Run a shell pipeline
 * ```ts
 * const process = await guest.exec(["sh", "-c", "echo hello | tr a-z A-Z"]);
 * console.log(await new Response(process.stdout).text());
 * ```
 *
 * @example Run commands in parallel
 * ```ts
 * const [date, uname] = await Promise.all([
 *   guest.exec(["date"]),
 *   guest.exec(["uname", "-a"]),
 * ]);
 * console.log(await new Response(date.stdout).text());
 * console.log(await new Response(uname.stdout).text());
 * ```
 */
export type Exec = (argv: readonly string[], options?: ExecOptions) => Promise<ChildProcess>;

export interface MountOptions {
  /** Filesystem type, such as `virtiofs`, `ext4`, or `tmpfs`. Omit for bind mounts. */
  type?: string;
  /** Linux mount flags. */
  flags?: number;
  /** Optional filesystem-specific mount data. */
  data?: string;
}

export type Mount = (
  source: string | null,
  target: string,
  options?: MountOptions,
) => Promise<void>;

export type Unmount = (target: string, options?: { flags?: number }) => Promise<void>;

export interface GuestClientCapabilities {
  ping(timeoutMs?: number): Promise<void>;
  readonly fs: FileSystem;
  readonly exec: Exec;
  readonly mount: Mount;
  readonly unmount: Unmount;
}

// A process may hold up to four blocked lanes (reap, stdout, stderr, one
// stdin write), so this cap keeps worst-case process traffic to half the
// 64-lane pool and everything else - notably the kill that unblocks a stuck
// pipe read - can always get a lane.
const MAX_PROCESSES = 8;

function byte_stream(data: FileData): ReadableStream<Uint8Array> {
  if (data instanceof ReadableStream) return data;
  if (data instanceof Blob) return data.stream();
  if (!(data instanceof Uint8Array))
    throw new TypeError("file data must be Uint8Array, Blob or ReadableStream");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

async function write_all(fd: GuestFd, data: Uint8Array, signal?: AbortSignal) {
  if (!(data instanceof Uint8Array)) throw new TypeError("file stream chunks must be Uint8Array");
  let offset = 0;
  while (offset < data.byteLength) {
    signal?.throwIfAborted();
    const written = await write(fd, data.subarray(offset, offset + CHUNK));
    if (written === 0) throw new SystemError(E.IO);
    offset += written;
  }
}

function* prefixes(path: string): Generator<string> {
  const parts = path.split("/");
  let accumulated = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "") {
      if (i === 0) accumulated = "/"; // absolute path root
      continue;
    }
    accumulated =
      accumulated === "" || accumulated === "/" ? accumulated + part : `${accumulated}/${part}`;
    yield accumulated;
  }
}

class GuestClient {
  #session: Promise<GuestSession> | null = null;
  #processes = 0;
  #process_waiters = new Set<() => void>();
  private readonly vsock: VsockDevice;
  private readonly abi: AgentAbi | undefined;

  constructor(vsock: VsockDevice, abi?: AgentAbi) {
    if (abi !== undefined && abi !== "wasm32" && abi !== "wasm64") {
      throw new RangeError("unsupported agent ABI");
    }
    this.vsock = vsock;
    this.abi = abi;
  }

  // Lazy, memoized connect; cleared on failure so the next call retries. This
  // is what machine.ts's readiness loop depends on.
  #connect(timeoutMs?: number): Promise<GuestSession> {
    if (!this.#session) {
      const attempt = GuestSession.connect(this.vsock, { abi: this.abi, timeoutMs }).catch(
        (error: unknown) => {
          if (this.#session === attempt) this.#session = null;
          throw error;
        },
      );
      this.#session = attempt;
    }
    return this.#session;
  }

  async ping(timeoutMs = 5000) {
    await getpid(await this.#connect(timeoutMs));
  }

  async mount(source: string | null, target: string, options: MountOptions = {}) {
    await mount(
      await this.#connect(),
      source,
      target,
      options.type ?? null,
      options.flags ?? 0,
      options.data ?? null,
    );
  }

  async unmount(target: string, options: { flags?: number } = {}) {
    await umount2(await this.#connect(), target, options.flags ?? 0);
  }

  async readFile(path: string, options: { signal?: AbortSignal } = {}) {
    const session = await this.#connect();
    options.signal?.throwIfAborted();
    await using fd = await openat(session, path, O.RDONLY | O.CLOEXEC, 0);
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      options.signal?.throwIfAborted();
      const data = await read(fd, CHUNK);
      if (data.byteLength === 0) break;
      chunks.push(data);
      length += data.byteLength;
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }

  async readTextFile(path: string, options: { signal?: AbortSignal } = {}) {
    return new TextDecoder("utf-8", { fatal: true }).decode(await this.readFile(path, options));
  }

  async writeFile(path: string, data: FileData, options: WriteFileOptions = {}) {
    options.signal?.throwIfAborted();
    // Acquire the input before a potentially destructive open. In particular,
    // a locked stream must not truncate an existing destination before failing.
    const reader = byte_stream(data).getReader();
    try {
      const session = await this.#connect();
      options.signal?.throwIfAborted();
      let flags = O.WRONLY | O.CLOEXEC;
      if (options.create ?? true) flags |= O.CREAT;
      if (options.createNew) flags |= O.CREAT | O.EXCL;
      if (options.append) flags |= O.APPEND;
      else flags |= O.TRUNC;
      await using fd = await openat(session, path, flags, options.mode ?? 0o666);

      let remove_abort = () => {};
      try {
        if (options.signal) {
          const abort = () => {
            void reader.cancel(options.signal?.reason).catch(() => {});
          };
          options.signal.addEventListener("abort", abort, { once: true });
          remove_abort = () => options.signal?.removeEventListener("abort", abort);
          if (options.signal.aborted) abort();
        }
        for (;;) {
          options.signal?.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          await write_all(fd, value, options.signal);
        }
        // A cancelled reader resolves `done`; ensure abort still rejects.
        options.signal?.throwIfAborted();
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        options.signal?.throwIfAborted();
        throw error;
      } finally {
        remove_abort();
      }
    } finally {
      // Before open succeeds, leave the unread source intact for caller reuse.
      reader.releaseLock();
    }
  }

  writeTextFile(
    path: string,
    data: string | ReadableStream<string>,
    options: WriteFileOptions = {},
  ) {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data.pipeThrough(new TextEncoderStream());
    return this.writeFile(path, bytes, options);
  }

  async *readDir(path: string): AsyncIterable<DirEntry> {
    const session = await this.#connect();
    await using fd = await openat(session, path, O.RDONLY | O.DIRECTORY | O.CLOEXEC, 0);
    for (;;) {
      const buffer = await getdents64(fd, CHUNK);
      if (buffer.byteLength === 0) break;
      for (const { name, dtype } of parse_dirents(buffer)) {
        yield {
          name,
          isFile: dtype === DT.REG,
          isDirectory: dtype === DT.DIR,
          isSymlink: dtype === DT.LNK,
        };
      }
    }
  }

  async stat(path: string) {
    return statToInfo(await fstatat64(await this.#connect(), path, 0));
  }

  async lstat(path: string) {
    return statToInfo(await fstatat64(await this.#connect(), path, AT.SYMLINK_NOFOLLOW));
  }

  async mkdir(path: string, options: MkdirOptions = {}) {
    const session = await this.#connect();
    const mode = options.mode ?? 0o777;
    if (!options.recursive) {
      await mkdirat(session, path, mode);
      return;
    }
    for (const prefix of prefixes(path)) {
      try {
        await mkdirat(session, prefix, mode);
      } catch (error) {
        if (!(error instanceof SystemError && error.code === "EEXIST")) throw error;
        const info = await fstatat64(session, prefix, 0);
        if (!statToInfo(info).isDirectory) {
          throw new SystemError(E.NOTDIR);
        }
      }
    }
  }

  async remove(path: string, options: { recursive?: boolean } = {}) {
    if (options.recursive) return this.#remove_recursive(path);
    await this.#unlink(await this.#connect(), path);
  }

  async #unlink(session: GuestSession, path: string) {
    try {
      await unlinkat(session, path, 0);
    } catch (error) {
      if (!(error instanceof SystemError && (error.code === "EISDIR" || error.code === "EPERM")))
        throw error;
      await unlinkat(session, path, AT.REMOVEDIR);
    }
  }

  async #remove_recursive(path: string) {
    const info = await this.lstat(path);
    const session = await this.#connect();
    if (!info.isDirectory) {
      await this.#unlink(session, path);
      return;
    }
    const names: string[] = [];
    for await (const entry of this.readDir(path)) names.push(entry.name);
    for (const name of names) await this.#remove_recursive(`${path}/${name}`);
    await unlinkat(session, path, AT.REMOVEDIR);
  }

  async rename(from: string, to: string) {
    await renameat(await this.#connect(), from, to);
  }

  async copyFile(from: string, to: string) {
    const session = await this.#connect();
    await using src_fd = await openat(session, from, O.RDONLY | O.CLOEXEC, 0);
    await using dst_fd = await openat(session, to, O.WRONLY | O.CREAT | O.CLOEXEC, 0o666);
    // Check the opened objects, not earlier path lookups: symlink/rename races
    // can otherwise turn the destination into the source before truncation.
    // Compare kernel-width values directly, without lossy JS number conversion.
    const src = await fstat64(src_fd);
    const dst = await fstat64(dst_fd);
    if (dst.st_dev === src.st_dev && dst.st_ino === src.st_ino) {
      throw new SystemError(E.INVAL);
    }
    await ftruncate64(dst_fd, 0n);
    for (;;) {
      const data = await read(src_fd, CHUNK);
      if (data.byteLength === 0) break;
      await write_all(dst_fd, data);
    }
  }

  async realPath(path: string) {
    const session = await this.#connect();
    await using fd = await openat(session, path, O.PATH | O.CLOEXEC, 0);
    const target = await readlinkat(session, `/proc/self/fd/${fd.fd}`, 4096);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(target);
  }

  async readLink(path: string) {
    const target = await readlinkat(await this.#connect(), path, 4096);
    if (target.byteLength === 4096) throw new SystemError(E.NAMETOOLONG);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(target);
  }

  async symlink(target: string, path: string) {
    await symlinkat(await this.#connect(), target, path);
  }

  async chmod(path: string, mode: number) {
    await fchmodat(await this.#connect(), path, mode);
  }

  async chown(path: string, uid: number, gid: number) {
    await fchownat(await this.#connect(), path, uid, gid);
  }

  async truncate(path: string, length = 0) {
    const session = await this.#connect();
    await using fd = await openat(session, path, O.WRONLY, 0);
    await ftruncate64(fd, BigInt(length));
  }

  async open(path: string, options: OpenOptions = {}) {
    const session = await this.#connect();
    // SDK handles belong to the agent, not to subsequently executed programs.
    // Set this atomically at open, rather than racing a later fcntl with spawn.
    return new FsFile(
      await openat(session, path, openFlags(options) | O.CLOEXEC, options.mode ?? 0o666),
    );
  }

  #acquire_process_slot(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const waiter = this.#process_waiters.values().next().value;
      if (waiter) {
        this.#process_waiters.delete(waiter);
        waiter();
      } else this.#processes--;
    };
    if (this.#processes < MAX_PROCESSES) {
      this.#processes++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const granted = () => {
        signal?.removeEventListener("abort", aborted);
        resolve(release);
      };
      const aborted = () => {
        if (!this.#process_waiters.delete(granted)) return;
        signal?.removeEventListener("abort", aborted);
        reject(signal?.reason);
      };
      this.#process_waiters.add(granted);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  async exec(argv: readonly string[], options: ExecOptions = {}) {
    if (!argv.length) throw new TypeError("exec argv must not be empty");
    const stdinMode = options.stdinMode ?? "buffered";
    if (stdinMode !== "buffered" && stdinMode !== "streaming")
      throw new TypeError("stdinMode must be buffered or streaming");
    options.signal?.throwIfAborted();
    const session = await this.#connect();
    options.signal?.throwIfAborted();
    const environment = {
      PATH: "/bin:/usr/bin:/sbin:/usr/sbin",
      HOME: "/root",
      TMPDIR: "/tmp",
      ...options.env,
    };
    const env = Object.entries(environment).map(([key, value]) => `${key}=${value}`);
    const release = await this.#acquire_process_slot(options.signal);
    try {
      // A grant resolves asynchronously: abort may arrive before this
      // continuation runs. Return the granted slot without starting a child.
      options.signal?.throwIfAborted();
      const spawned = await spawn(session, argv, options.cwd ?? "/tmp", env);
      return new ChildProcess({
        session,
        ...spawned,
        signal: options.signal,
        stdinMode,
        release,
      });
    } catch (error) {
      release();
      throw error;
    }
  }
}

/** @internal Explicit ABI selection requires a matching executor and system root. */
export function create_guest_client(
  vsock: VsockDevice,
  options: { abi?: AgentAbi } = {},
): GuestClientCapabilities {
  const client = new GuestClient(vsock, options.abi);
  return {
    ping: client.ping.bind(client),
    fs: {
      readFile: client.readFile.bind(client),
      readTextFile: client.readTextFile.bind(client),
      writeFile: client.writeFile.bind(client),
      writeTextFile: client.writeTextFile.bind(client),
      readDir: client.readDir.bind(client),
      stat: client.stat.bind(client),
      lstat: client.lstat.bind(client),
      mkdir: client.mkdir.bind(client),
      remove: client.remove.bind(client),
      rename: client.rename.bind(client),
      copyFile: client.copyFile.bind(client),
      realPath: client.realPath.bind(client),
      readLink: client.readLink.bind(client),
      symlink: client.symlink.bind(client),
      chmod: client.chmod.bind(client),
      chown: client.chown.bind(client),
      truncate: client.truncate.bind(client),
      open: client.open.bind(client),
    },
    exec: client.exec.bind(client),
    mount: client.mount.bind(client),
    unmount: client.unmount.bind(client),
  };
}
