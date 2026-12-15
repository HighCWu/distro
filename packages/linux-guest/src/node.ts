// SPDX-License-Identifier: MIT

import {
  decode_linux_bytes,
  encode_linux_string,
  type FS,
  type FSAttributes,
  type FSCreateContext,
  type FSDirectoryEntry,
  FSError,
  type FSSetAttributes,
  type FSStat,
  type FSTimestamp,
} from "@wasys-dev/kernel";
import { constants, type BigIntStats } from "node:fs";
import {
  access,
  chmod,
  lchown,
  link,
  lstat,
  lutimes,
  mkdir,
  open,
  type FileHandle,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  statfs,
  symlink,
  unlink,
} from "node:fs/promises";
import path from "node:path";

const known_errors = new Set([
  "EAGAIN",
  "EACCES",
  "EBADF",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EFBIG",
  "EINTR",
  "EINVAL",
  "EIO",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENOENT",
  "ENODEV",
  "ENFILE",
  "ENOMEM",
  "ENOSPC",
  "ENOSYS",
  "ENOTDIR",
  "ENOTEMPTY",
  "ENXIO",
  "EOPNOTSUPP",
  "EPERM",
  "EPIPE",
  "EOVERFLOW",
  "EROFS",
  "ESPIPE",
  "ETXTBSY",
  "EXDEV",
  "EMLINK",
]);

function filesystem_error(error: unknown): never {
  if (error instanceof FSError) throw error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code && known_errors.has(code)) {
    throw new FSError(code as ConstructorParameters<typeof FSError>[0], (error as Error).message);
  }
  throw new FSError("EIO", error instanceof Error ? error.message : String(error));
}

async function node_call<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    filesystem_error(error);
  }
}

function host_path(value: string): string | Buffer {
  if (process.platform === "win32") {
    if (!value.isWellFormed())
      throw new FSError("EINVAL", "path contains an unpaired UTF-16 surrogate");
    return value;
  }
  const encoded = encode_linux_string(value);
  if (decode_linux_bytes(encoded) !== value)
    throw new FSError("EINVAL", "path is not a canonical lossless Linux string");
  return Buffer.from(encoded);
}

function host_name(value: string | Buffer): string {
  return typeof value === "string" ? value : decode_linux_bytes(value);
}

async function host_realpath(value: string): Promise<string> {
  if (process.platform === "win32") return await node_call(realpath(host_path(value)));
  return decode_linux_bytes(await node_call(realpath(host_path(value), { encoding: "buffer" })));
}

async function host_readlink(value: string): Promise<string> {
  if (process.platform === "win32") return await node_call(readlink(host_path(value)));
  return decode_linux_bytes(await node_call(readlink(host_path(value), { encoding: "buffer" })));
}

async function host_readdir(value: string) {
  if (process.platform === "win32")
    return await node_call(readdir(host_path(value), { withFileTypes: true }));
  return await node_call(readdir(host_path(value), { withFileTypes: true, encoding: "buffer" }));
}

function valid_name(name: string) {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\0") ||
    name.includes(path.sep)
  ) {
    throw new FSError("EINVAL", "invalid path component");
  }
  return name;
}

function seconds(nanoseconds: bigint) {
  let whole = nanoseconds / 1_000_000_000n;
  let remainder = nanoseconds % 1_000_000_000n;
  if (remainder < 0n) {
    whole--;
    remainder += 1_000_000_000n;
  }
  return {
    seconds: whole,
    nanoseconds: Number(remainder),
  };
}

function timestamp_argument(timestamp: FSTimestamp) {
  const whole = Number(timestamp.seconds);
  const fraction = timestamp.nanoseconds ?? 0;
  if (
    !Number.isSafeInteger(whole) ||
    !Number.isInteger(fraction) ||
    fraction < 0 ||
    fraction >= 1_000_000_000
  ) {
    throw new FSError("EINVAL", "invalid or unrepresentable timestamp");
  }
  // Node treats negative numeric utimes arguments as "now". Numeric strings
  // preserve pre-epoch times, and avoid Date's millisecond truncation.
  return String(whole + fraction / 1_000_000_000);
}

function attributes(stats: BigIntStats): FSAttributes {
  return {
    mode: Number(stats.mode),
    size: stats.size,
    blocks: stats.blocks,
    nlink: Number(stats.nlink),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    rdev: Number(stats.rdev),
    blockSize: Number(stats.blksize),
    atime: seconds(stats.atimeNs),
    mtime: seconds(stats.mtimeNs),
    ctime: seconds(stats.ctimeNs),
  };
}

function checked_offset(value: bigint) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new FSError("EINVAL", "offset exceeds JavaScript's integer range");
  }
  return result;
}

function checked_range(offset: bigint, length: number) {
  const start = checked_offset(offset);
  if (!Number.isSafeInteger(length) || length < 0 || length > Number.MAX_SAFE_INTEGER - start) {
    throw new FSError("EINVAL", "I/O range exceeds JavaScript's integer range");
  }
  return start;
}

// The guest uses asm-generic Linux open flags. Translate them rather than
// relying on their values happening to match the host's node:fs constants.
const linux_open = {
  access: 0x3,
  readonly: 0,
  writeonly: 0x1,
  readwrite: 0x2,
  create: 0x40,
  exclusive: 0x80,
  noTerminal: 0x100,
  truncate: 0x200,
  append: 0x400,
  nonblocking: 0x800,
  dataSync: 0x1000,
  direct: 0x4000,
  largeFile: 0x8000,
  directory: 0x10000,
  noFollow: 0x20000,
  noAtime: 0x40000,
  closeOnExec: 0x80000,
  sync: 0x100000,
  path: 0x200000,
  temporaryFile: 0x400000,
} as const;

const host_constants = constants as unknown as Record<string, number | undefined>;

function translate_open_flags(flags: number) {
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff_ffff) {
    throw new FSError("EINVAL", "invalid Linux open flags");
  }

  let remaining = flags;
  const access = remaining & linux_open.access;
  remaining &= ~linux_open.access;
  let result: number;
  if (access === linux_open.readonly) result = constants.O_RDONLY;
  else if (access === linux_open.writeonly) result = constants.O_WRONLY;
  else if (access === linux_open.readwrite) result = constants.O_RDWR;
  else throw new FSError("EINVAL", "invalid Linux open access mode");

  const map = (linux: number, host: number | undefined, name: string) => {
    if (!(remaining & linux)) return;
    remaining &= ~linux;
    if (host === undefined) {
      throw new FSError("EOPNOTSUPP", `${name} is not supported by this host`);
    }
    result |= host;
  };

  map(linux_open.create, constants.O_CREAT, "O_CREAT");
  map(linux_open.exclusive, constants.O_EXCL, "O_EXCL");
  map(linux_open.noTerminal, constants.O_NOCTTY, "O_NOCTTY");
  map(linux_open.truncate, constants.O_TRUNC, "O_TRUNC");
  map(linux_open.append, constants.O_APPEND, "O_APPEND");
  map(linux_open.nonblocking, constants.O_NONBLOCK, "O_NONBLOCK");
  if (remaining & linux_open.sync) {
    remaining &= ~(linux_open.sync | linux_open.dataSync);
    result |= constants.O_SYNC;
  } else {
    map(linux_open.dataSync, host_constants.O_DSYNC, "O_DSYNC");
  }
  map(linux_open.direct, host_constants.O_DIRECT, "O_DIRECT");
  map(linux_open.directory, constants.O_DIRECTORY, "O_DIRECTORY");
  map(linux_open.noFollow, constants.O_NOFOLLOW, "O_NOFOLLOW");
  map(linux_open.noAtime, host_constants.O_NOATIME, "O_NOATIME");

  // File descriptors never cross the JavaScript boundary, and Node already
  // opens its own descriptors close-on-exec. O_LARGEFILE is similarly a guest
  // ABI implementation detail rather than a host open mode.
  remaining &= ~(linux_open.largeFile | linux_open.closeOnExec);

  if (remaining & (linux_open.path | linux_open.temporaryFile)) {
    throw new FSError("EOPNOTSUPP", "unsupported Linux open mode");
  }
  if (remaining !== 0) {
    throw new FSError("EINVAL", `unsupported Linux open flags 0x${remaining.toString(16)}`);
  }
  return result;
}

function may_write(flags: number) {
  const access = flags & linux_open.access;
  return (
    access === linux_open.writeonly ||
    access === linux_open.readwrite ||
    (flags &
      (linux_open.create | linux_open.truncate | linux_open.append | linux_open.temporaryFile)) !==
      0
  );
}

class Node {
  parts: string[];
  identity: string | undefined;
  attached = true;
  readonly files = new Set<FileHandle>();
  readonly writableFiles = new Set<FileHandle>();
  readonly children = new Map<string, WeakRef<Node>>();
  parent: WeakRef<Node> | undefined;

  constructor(parts: string[]) {
    this.parts = parts;
  }
}

class Handle {
  readonly node: Node;
  readonly file: FileHandle | undefined;
  readonly directory: boolean;
  readonly writable: boolean;
  readonly openFlags: number;
  positionalFile: FileHandle | undefined;
  closed = false;

  constructor(node: Node, file?: FileHandle, directory = false, writable = false, openFlags = 0) {
    this.node = node;
    this.file = file;
    this.directory = directory;
    this.writable = writable;
    this.openFlags = openFlags;
    if (file) node.files.add(file);
    if (file && writable) node.writableFiles.add(file);
  }
}

export interface NodeFSOptions {
  /** Reject backend mutations. Also mount with MS_RDONLY for Linux read-only
   * permission probes: upstream virtio-fs default_permissions can bypass ACCESS. */
  readOnly?: boolean;
}

/**
 * A virtio-fs backend rooted at a host `node:fs` directory.
 *
 * Symbolic links are returned without following their final targets; the guest
 * kernel resolves them inside the guest namespace. Path and symlink escapes are
 * rejected when the host directory is stable.
 * On Linux, live directory descriptors can recover in-root host renames via
 * procfs and enumerate a removed empty directory through its live descriptor.
 * Traversal after a directory moves outside the shared root is not provided.
 *
 * Use an application-owned directory. This is not a sandbox against another
 * host process concurrently restructuring the shared tree: standard Node APIs
 * cannot resolve every operation beneath a trusted directory descriptor.
 */
export class NodeFS implements FS<Node, Handle> {
  readonly root: Node;
  readonly readOnly: boolean;
  readonly #root_path: Promise<string>;
  readonly #nodes = new Map<string, Node>();
  readonly #inodes = new Map<string, Node>();
  readonly #ownedNodes = new WeakSet<Node>();
  #path_tail = Promise.resolve();

  constructor(root: string, options: NodeFSOptions = {}) {
    this.root = new Node([]);
    this.#ownedNodes.add(this.root);
    this.readOnly = options.readOnly ?? false;
    this.#nodes.set("", this.root);
    this.#root_path = host_realpath(path.resolve(root));
  }

  // Keep validation and its later pathname syscall together relative to every
  // other operation through this adapter. Host namespace changes remain the
  // documented limitation above.
  #path_operation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#path_tail.then(operation, operation);
    this.#path_tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #writable() {
    if (this.readOnly) throw new FSError("EROFS", "filesystem is read-only");
  }

  #node(parts: string[], stats: BigIntStats) {
    const key = parts.join("/");
    const identity = `${stats.dev}:${stats.ino}`;
    let node = this.#nodes.get(key);
    if (node && node.identity !== undefined && node.identity !== identity) {
      this.#forget(parts);
      node = undefined;
    }
    // An open, unlinked inode cannot be reused by the host filesystem.
    const share = stats.ino !== 0n;
    if (!node && share) node = this.#inodes.get(identity);
    if (!node) {
      node = new Node(parts);
      this.#ownedNodes.add(node);
    }
    // A directory seen under a new name is a move, not a hard-link alias.
    if (stats.isDirectory() && node.parts.join("/") !== key) this.#move_directory(node, parts);
    node.identity = identity;
    node.parts = parts;
    node.attached = true;
    this.#nodes.set(key, node);
    this.#remember_child(parts, node);
    if (share) this.#inodes.set(identity, node);
    return node;
  }

  #collect_inode(node: Node) {
    if (
      !node.attached &&
      !node.files.size &&
      node.identity &&
      this.#inodes.get(node.identity) === node
    )
      this.#inodes.delete(node.identity);
  }

  #owned_node(node: Node) {
    if (!(node instanceof Node) || !this.#ownedNodes.has(node)) {
      throw new FSError("EINVAL", "node belongs to another filesystem");
    }
    return node;
  }

  #parts(node: Node) {
    this.#owned_node(node);
    if (!node.attached) {
      throw new FSError("ENOENT", "filesystem node is no longer attached");
    }
    return node.parts;
  }

  #handle(node: Node, handle: Handle) {
    this.#owned_node(node);
    if (!(handle instanceof Handle) || handle.node !== node || handle.closed) {
      throw new FSError("EBADF", "handle does not belong to this node");
    }
    return handle;
  }

  #file(node: Node, handle: Handle) {
    const current = this.#handle(node, handle);
    if (!current.file) throw new FSError("EBADF");
    // An unlinked node remains usable through its own open descriptor.
    return current.file;
  }

  async #path(parts: readonly string[]) {
    const root = await this.#root_path;
    const result = path.resolve(root, ...parts);
    const relative = path.relative(root, result);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new FSError("EACCES", "path escapes the shared directory");
    }
    return result;
  }

  async #validated_path(parts: readonly string[], directory = false) {
    // This proves containment only for the namespace observed now. The later
    // Node pathname syscall resolves ancestors again, so this cannot be a
    // security boundary against concurrent host mutation. Closing that race
    // requires descriptor-relative/openat2 operations Node does not expose.
    const root = await this.#root_path;
    const result = await this.#path(parts);
    const parent = directory || parts.length === 0 ? result : path.dirname(result);
    const actual_parent = await host_realpath(parent);
    const relative = path.relative(root, actual_parent);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new FSError("EACCES", "path escapes through a symbolic link");
    }
    return result;
  }

  async #stats(node: Node) {
    for (;;) {
      const parent = node.parent?.deref();
      if (!node.attached && parent) await this.#directory_parts(parent);
      const parts = this.#parts(node);
      let stats: BigIntStats;
      try {
        stats = await node_call(
          lstat(host_path(await this.#validated_path(parts)), { bigint: true }),
        );
      } catch (error) {
        // A cached child can be the first operation after its parent moved.
        // Its old pathname may have vanished before an identity comparison is
        // possible. Recover the parent and retry only when that moved this node.
        if (error instanceof FSError && (error.errno === 2 || error.errno === 20)) {
          const previous = parts.join("/");
          if (parent) {
            try {
              await this.#directory_parts(parent);
            } catch (parentError) {
              if (
                !(parentError instanceof FSError) ||
                (parentError.errno !== 2 && parentError.errno !== 20)
              )
                throw parentError;
            }
          }
          if (node.attached && node.parts.join("/") !== previous) continue;
          // A host unlink can remove just the selected hard-link alias.
          // Retire it and retry another known name of this same inode.
          this.#forget(parts);
          if (node.attached) continue;
        }
        throw error;
      }
      const identity = `${stats.dev}:${stats.ino}`;
      if (node.identity === undefined) node.identity = identity;
      if (node.identity === identity) return stats;
      if (parent) {
        const previous = parts.join("/");
        await this.#directory_parts(parent);
        if (node.attached && node.parts.join("/") !== previous) continue;
      }
      // A completed host replacement must not rebind a cached inode. Remove
      // this stale alias; another known hard link can still identify it.
      this.#forget(parts);
      if (!node.attached) throw new FSError("ENOENT", "cached inode pathname was replaced");
    }
  }

  async #directory_parts(node: Node) {
    this.#owned_node(node);
    const parent = node.parent?.deref();
    if (parent) await this.#directory_parts(parent);
    const file = node.files.values().next().value;
    if (process.platform === "linux" && file) {
      // Keep the normal case independent of procfs, and leave cached child
      // bindings intact until a moved directory has been located.
      if (node.attached) {
        try {
          const target = await this.#validated_path(node.parts, true);
          const current = await node_call(lstat(host_path(target), { bigint: true }));
          if (`${current.dev}:${current.ino}` === node.identity && current.isDirectory())
            return node.parts;
        } catch (error) {
          if (!(error instanceof FSError)) throw error;
        }
      }
      const opened = await node_call(file.stat({ bigint: true }));
      if (opened.isDirectory()) {
        // Linux procfs resolves this live descriptor after a host rename.
        // Verify the resulting pathname still denotes that descriptor before
        // rebasing cached children. This does not make pathname I/O race-free.
        const target = await host_realpath(`/proc/self/fd/${file.fd}`);
        const root = await this.#root_path;
        const relative = path.relative(root, target);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
          throw new FSError("EACCES", "open directory moved outside the shared root");
        const actual = await node_call(lstat(host_path(target), { bigint: true }));
        if (actual.dev !== opened.dev || actual.ino !== opened.ino)
          throw new FSError("ENOENT", "open directory pathname was replaced");
        const parts = relative ? relative.split(path.sep) : [];
        if (!node.attached || node.parts.join("/") !== parts.join("/"))
          this.#move_directory(node, parts);
      }
    }
    // Parent node IDs identify an inode, not whichever directory happens to
    // occupy its old pathname. Validate before resolving a child operation.
    await this.#validated_path(this.#parts(node), true);
    if (!(await this.#stats(node)).isDirectory()) throw new FSError("ENOTDIR");
    return this.#parts(node);
  }

  #move_directory(node: Node, parts: string[]) {
    const old = node.parts.join("/");
    const destination = parts.join("/");
    const relocateChildren = node.attached && this.#nodes.get(old) === node;
    this.#nodes.get(node.parts.slice(0, -1).join("/"))?.children.delete(node.parts.at(-1)!);
    this.#forget(parts);
    const affected = new Set<Node>();
    for (const [key, child] of [...this.#nodes]) {
      if (relocateChildren && (key === old || key.startsWith(`${old}/`))) {
        this.#nodes.delete(key);
        const moved = [...parts, ...key.split("/").slice(node.parts.length)];
        this.#nodes.set(moved.join("/"), child);
        affected.add(child);
      }
    }
    this.#nodes.set(destination, node);
    affected.add(node);
    for (const child of affected) this.#refresh_path(child);
    this.#restore_children(node, parts);
  }

  #remember_child(parts: readonly string[], node: Node) {
    const parent = parts.length ? this.#nodes.get(parts.slice(0, -1).join("/")) : undefined;
    if (parent) {
      parent.children.set(parts.at(-1)!, new WeakRef(node));
      if (parts.join("/") === node.parts.join("/")) node.parent = new WeakRef(parent);
    }
  }

  #restore_children(parent: Node, parts: string[]) {
    for (const [name, reference] of parent.children) {
      const child = reference.deref();
      if (!child) {
        parent.children.delete(name);
        continue;
      }
      const childParts = [...parts, name];
      this.#nodes.set(childParts.join("/"), child);
      if (child.identity) this.#inodes.set(child.identity, child);
      this.#refresh_path(child);
      this.#restore_children(child, childParts);
    }
  }

  #forget(parts: readonly string[]) {
    const key = parts.join("/");
    if (parts.length) this.#nodes.get(parts.slice(0, -1).join("/"))?.children.delete(parts.at(-1)!);
    const affected = new Set<Node>();
    for (const [candidate, node] of this.#nodes) {
      if (candidate === key || candidate.startsWith(`${key}/`)) {
        this.#nodes.delete(candidate);
        affected.add(node);
      }
    }
    for (const node of affected) this.#refresh_path(node);
  }

  #refresh_path(node: Node) {
    for (const [key, candidate] of this.#nodes) {
      if (candidate === node) {
        node.parts = key ? key.split("/") : [];
        node.attached = true;
        this.#remember_child(node.parts, node);
        return;
      }
    }
    node.attached = false;
    this.#collect_inode(node);
  }

  async lookup(parent: Node, name: string) {
    return await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      try {
        const stats = await node_call(
          lstat(host_path(await this.#validated_path(parts)), { bigint: true }),
        );
        return this.#node(parts, stats);
      } catch (error) {
        if (error instanceof FSError && (error as { readonly errno: number }).errno === 2) {
          this.#forget(parts);
          return undefined;
        }
        throw error;
      }
    });
  }

  async getattr(node: Node, handle?: Handle) {
    if (handle !== undefined) this.#handle(node, handle);
    if (handle?.file) {
      return attributes(await node_call(handle.file.stat({ bigint: true })));
    }
    return await this.#path_operation(async () => {
      this.#owned_node(node);
      // Linux can omit FH even for fstat. A host rename may replace this
      // pathname before LOOKUP notices and detaches the cached generation.
      // A live descriptor identifies the requested inode in either case.
      const file = node.files.values().next().value;
      if (file) return attributes(await node_call(file.stat({ bigint: true })));
      return attributes(await this.#stats(node));
    });
  }

  async readlink(node: Node) {
    return await this.#path_operation(async () => {
      await this.#stats(node);
      return await host_readlink(await this.#validated_path(this.#parts(node)));
    });
  }

  async symlink(parent: Node, name: string, target: string, _context: FSCreateContext) {
    this.#writable();
    return await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      await node_call(symlink(host_path(target), host_path(await this.#validated_path(parts))));
      return this.#node(
        parts,
        await node_call(lstat(host_path(await this.#validated_path(parts)), { bigint: true })),
      );
    });
  }

  async #setattr(node: Node, changes: FSSetAttributes, file?: FileHandle) {
    const explicit_atime =
      typeof changes.atime === "object" ? timestamp_argument(changes.atime) : undefined;
    const explicit_mtime =
      typeof changes.mtime === "object" ? timestamp_argument(changes.mtime) : undefined;
    if (!file) await this.#stats(node);
    const target = file ? undefined : await this.#validated_path(this.#parts(node));
    const current = async () =>
      file ? await node_call(file.stat({ bigint: true })) : await this.#stats(node);
    try {
      if (changes.mode !== undefined) {
        if (file) await file.chmod(changes.mode & 0o7777);
        else {
          if ((await this.#stats(node)).isSymbolicLink()) {
            throw new FSError("EOPNOTSUPP", "cannot change a symbolic link's mode");
          }
          await chmod(host_path(target!), changes.mode & 0o7777);
        }
      }
      if (changes.uid !== undefined || changes.gid !== undefined) {
        const existing = await current();
        const uid = changes.uid ?? Number(existing.uid);
        const gid = changes.gid ?? Number(existing.gid);
        if (file) await file.chown(uid, gid);
        else await lchown(host_path(target!), uid, gid);
      }
      if (changes.size !== undefined) {
        const size = checked_offset(changes.size);
        if (file) await file.truncate(size);
        else {
          const temporary = await this.#open_file(node, linux_open.writeonly);
          try {
            await temporary.truncate(size);
          } finally {
            await temporary.close();
          }
        }
      }
      if (changes.atime !== undefined || changes.mtime !== undefined) {
        const existing = await current();
        const now = String(Date.now() / 1000);
        const time = (
          value: FSSetAttributes["atime"],
          explicit: string | undefined,
          fallback: bigint,
        ) => {
          if (value === undefined) return timestamp_argument(seconds(fallback));
          return value === "now" ? now : explicit!;
        };
        const atime = time(changes.atime, explicit_atime, existing.atimeNs);
        const mtime = time(changes.mtime, explicit_mtime, existing.mtimeNs);
        if (file) await file.utimes(atime, mtime);
        else await lutimes(host_path(target!), atime, mtime);
      }
      return attributes(await current());
    } catch (error) {
      filesystem_error(error);
    }
  }

  async setattr(node: Node, changes: FSSetAttributes, handle?: Handle) {
    this.#writable();
    if (handle !== undefined) this.#handle(node, handle);
    if (handle !== undefined && changes.size !== undefined && !handle.writable)
      throw new FSError("EINVAL", "file handle is not writable for truncation");
    if (handle?.file) {
      return await this.#setattr(node, changes, handle.file);
    }
    return await this.#path_operation(async () => {
      this.#owned_node(node);
      // Like GETATTR, SETATTR may omit FH while a host replacement has not
      // yet been observed by LOOKUP. Prefer this inode's live descriptor
      // even while its cached name is still marked attached.
      const file = (changes.size === undefined ? node.files : node.writableFiles)
        .values()
        .next().value;
      return await this.#setattr(node, changes, file);
    });
  }

  async open(node: Node, flags: number) {
    if (this.readOnly && may_write(flags)) this.#writable();
    return await this.#path_operation(
      async () =>
        new Handle(
          node,
          await this.#open_file(node, flags),
          false,
          (flags & linux_open.access) !== linux_open.readonly,
          flags,
        ),
    );
  }

  async #open_file(node: Node, flags: number) {
    const host_flags = translate_open_flags(flags) | constants.O_NOFOLLOW;
    const expected = await this.#stats(node);
    const target = await this.#validated_path(this.#parts(node));
    const truncate = expected.isFile() && !!(host_flags & constants.O_TRUNC);
    let checked_flags = truncate ? host_flags & ~constants.O_TRUNC : host_flags;
    // Verify the opened inode before any truncation. Linux O_RDONLY|O_TRUNC
    // also requires write permission; keep its logical handle read-only even
    // though truncating that verified descriptor requires a writable host fd.
    const writable = (flags & linux_open.access) !== linux_open.readonly;
    if (truncate && !writable) checked_flags |= constants.O_RDWR;
    const file = await node_call(open(host_path(target), checked_flags));
    try {
      const actual = await node_call(file.stat({ bigint: true }));
      if (actual.dev !== expected.dev || actual.ino !== expected.ino)
        throw new FSError("ENOENT", "opened file no longer identifies the cached inode");
      if (truncate) await node_call(file.truncate(0));
      return file;
    } catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
  }

  async create(parent: Node, name: string, flags: number, context: FSCreateContext) {
    this.#writable();
    const host_flags =
      translate_open_flags(flags | linux_open.create) | constants.O_CREAT | constants.O_NOFOLLOW;
    return await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      const target = await this.#validated_path(parts);
      let file: FileHandle;
      let created = false;
      for (;;) {
        try {
          file = await open(
            host_path(target),
            host_flags | constants.O_EXCL,
            context.mode & 0o7777,
          );
          created = true;
          break;
        } catch (error) {
          if (host_flags & constants.O_EXCL || (error as NodeJS.ErrnoException)?.code !== "EEXIST")
            filesystem_error(error);
        }
        try {
          file = await open(
            host_path(target),
            host_flags & ~(constants.O_CREAT | constants.O_EXCL),
          );
          break;
        } catch (error) {
          // An external unlink can race the EEXIST observation. Retry actual
          // creation rather than applying creation mode to an existing inode.
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") filesystem_error(error);
        }
      }
      try {
        const stats = await node_call(file.stat({ bigint: true }));
        if (created) {
          // FUSE already applied the Linux caller's umask. Undo only the
          // host umask's extra permission filtering, preserving inherited
          // or kernel-filtered special bits and never changing global umask.
          const mode = (Number(stats.mode) & 0o7000) | (context.mode & 0o777);
          if ((Number(stats.mode) & 0o7777) !== mode) await node_call(file.chmod(mode));
        }
        const node = this.#node(parts, stats);
        return {
          node,
          handle: new Handle(
            node,
            file,
            false,
            (flags & linux_open.access) !== linux_open.readonly,
            flags,
          ),
        };
      } catch (error) {
        await file.close().catch(() => {});
        throw error;
      }
    });
  }

  async read(node: Node, handle: Handle, offset: bigint, length: number) {
    const file = this.#file(node, handle);
    const start = checked_range(offset, length);
    const buffer = new Uint8Array(length);
    const { bytesRead } = await node_call(file.read(buffer, 0, length, start));
    return buffer.subarray(0, bytesRead);
  }

  async #positional_file(node: Node, handle: Handle, original: FileHandle) {
    if (handle.positionalFile) return handle.positionalFile;

    // These are descriptor status flags that affect I/O behavior. Path and
    // creation flags must not be replayed when duplicating the held inode.
    const preserved =
      handle.openFlags &
      (linux_open.noTerminal |
        linux_open.nonblocking |
        linux_open.dataSync |
        linux_open.direct |
        linux_open.noAtime |
        linux_open.sync |
        linux_open.largeFile |
        linux_open.closeOnExec);
    const flags = linux_open.writeonly | preserved;
    const positional =
      process.platform === "linux"
        ? await node_call(open(`/proc/self/fd/${original.fd}`, translate_open_flags(flags)))
        : await this.#open_file(node, flags);
    try {
      const [expected, actual] = await Promise.all([
        node_call(original.stat({ bigint: true })),
        node_call(positional.stat({ bigint: true })),
      ]);
      if (expected.dev !== actual.dev || expected.ino !== actual.ino)
        throw new FSError("ENOENT", "positional descriptor no longer identifies the open inode");
    } catch (error) {
      await positional.close().catch(() => {});
      throw error;
    }

    handle.positionalFile = positional;
    node.files.add(positional);
    node.writableFiles.add(positional);
    return positional;
  }

  async write(node: Node, handle: Handle, offset: bigint, data: Uint8Array, flags?: number) {
    this.#writable();
    const file = this.#file(node, handle);
    if (!handle.writable) throw new FSError("EBADF", "file handle is not writable");
    const start = checked_range(offset, data.byteLength);

    // Node cannot clear O_APPEND on a FileHandle. When F_SETFL removed it
    // from a handle that was originally opened with O_APPEND, use one cached
    // descriptor for positional writes to that same inode. Other writes stay
    // on the original descriptor, preserving host O_APPEND atomicity.
    if (
      !(handle.openFlags & linux_open.append) ||
      flags === undefined ||
      flags & linux_open.append
    ) {
      const { bytesWritten } = await node_call(file.write(data, 0, data.byteLength, start));
      return bytesWritten;
    }

    return await this.#path_operation(async () => {
      const current = this.#file(node, handle);
      if (!handle.writable) throw new FSError("EBADF", "file handle is not writable");
      const positional = await this.#positional_file(node, handle, current);
      const { bytesWritten } = await node_call(positional.write(data, 0, data.byteLength, start));
      return bytesWritten;
    });
  }

  async flush(node: Node, handle: Handle) {
    await node_call(this.#file(node, handle).datasync());
  }

  async fsync(node: Node, handle: Handle, dataOnly: boolean) {
    const current = this.#handle(node, handle);
    if (current.directory && !current.file) {
      throw new FSError("EOPNOTSUPP", "host directory synchronization is unavailable");
    }
    const file = this.#file(node, handle);
    // Directories have namespace metadata, not ordinary file data. Use fsync
    // for FSYNCDIR even when FUSE supplies its data-only hint.
    await node_call(dataOnly && !current.directory ? file.datasync() : file.sync());
  }

  async release(node: Node, handle: Handle) {
    await this.#path_operation(async () => {
      const file = this.#file(node, handle);
      handle.closed = true;
      const files = handle.positionalFile ? [file, handle.positionalFile] : [file];
      handle.positionalFile = undefined;
      const results = await Promise.allSettled(
        files.map(async (file) => {
          try {
            await node_call(file.close());
          } finally {
            node.files.delete(file);
            node.writableFiles.delete(file);
          }
        }),
      );
      this.#collect_inode(node);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    });
  }

  async opendir(node: Node) {
    return await this.#path_operation(async () => {
      const stats = await this.#stats(node);
      if (!stats.isDirectory()) throw new FSError("ENOTDIR");
      // Windows does not expose directory opens through Node's regular open
      // API. Keep enumeration available there; fsync reports unsupported.
      if (process.platform === "win32" || constants.O_DIRECTORY === undefined) {
        return new Handle(node, undefined, true);
      }
      // A host replacement can occur after the directory preflight too.
      // Use the ordinary verified open before publishing a directory handle.
      const file = await this.#open_file(node, linux_open.directory);
      return new Handle(node, file, true);
    });
  }

  async releasedir(node: Node, handle: Handle) {
    const current = this.#handle(node, handle);
    if (!current.directory) throw new FSError("EBADF", "not a directory handle");
    if (current.file) await this.release(node, current);
    else current.closed = true;
  }

  async readdir(node: Node, handle: Handle): Promise<FSDirectoryEntry<Node>[]> {
    this.#handle(node, handle);
    return await this.#path_operation(async () => {
      // A release already ahead of this read may have closed the handle
      // after its initial admission check, including when close reports error.
      const current = this.#handle(node, handle);
      if (process.platform === "linux" && current.file) {
        const opened = await node_call(current.file.stat({ bigint: true }));
        if (opened.isDirectory() && opened.nlink === 0n) {
          const entries = await host_readdir(`/proc/self/fd/${current.file.fd}`);
          if (entries.length)
            throw new FSError("EIO", "removed directory contains unexpected entries");
          return [];
        }
      }
      const parts = await this.#directory_parts(node);
      const target = await this.#validated_path(parts);
      const result: FSDirectoryEntry<Node>[] = [];
      for (const entry of await host_readdir(target)) {
        const name = host_name(entry.name);
        result.push({
          name,
          node: this.#node(
            [...parts, name],
            await node_call(
              lstat(host_path(await this.#validated_path([...parts, name])), { bigint: true }),
            ),
          ),
          type: entry.isFile()
            ? "file"
            : entry.isDirectory()
              ? "directory"
              : entry.isSymbolicLink()
                ? "symlink"
                : entry.isFIFO()
                  ? "fifo"
                  : entry.isCharacterDevice()
                    ? "character"
                    : entry.isBlockDevice()
                      ? "block"
                      : entry.isSocket()
                        ? "socket"
                        : undefined,
        });
      }
      return result;
    });
  }

  async mkdir(parent: Node, name: string, context: FSCreateContext) {
    this.#writable();
    return await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      const target = await this.#validated_path(parts);
      await node_call(
        mkdir(host_path(target), {
          mode: context.mode & 0o7777,
        }),
      );
      const stats = await node_call(lstat(host_path(target), { bigint: true }));
      const mode = (Number(stats.mode) & 0o7000) | (context.mode & 0o777);
      if ((Number(stats.mode) & 0o7777) !== mode) await node_call(chmod(host_path(target), mode));
      return this.#node(parts, stats);
    });
  }

  async unlink(parent: Node, name: string) {
    this.#writable();
    await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      await node_call(lstat(host_path(await this.#validated_path(parts)), { bigint: true }));
      await node_call(unlink(host_path(await this.#validated_path(parts))));
      this.#forget(parts);
    });
  }

  async rmdir(parent: Node, name: string) {
    this.#writable();
    await this.#path_operation(async () => {
      const parts = [...(await this.#directory_parts(parent)), valid_name(name)];
      await node_call(lstat(host_path(await this.#validated_path(parts)), { bigint: true }));
      await node_call(rmdir(host_path(await this.#validated_path(parts))));
      this.#forget(parts);
    });
  }

  async rename(oldParent: Node, oldName: string, newParent: Node, newName: string) {
    this.#writable();
    await this.#path_operation(async () => {
      const old_parts = [...(await this.#directory_parts(oldParent)), valid_name(oldName)];
      const new_parts = [...(await this.#directory_parts(newParent)), valid_name(newName)];
      const source = await this.#validated_path(old_parts);
      const source_stats = await node_call(lstat(host_path(source), { bigint: true }));
      const destination = await this.#validated_path(new_parts);
      let unchanged = old_parts.join("/") === new_parts.join("/");
      if (!unchanged) {
        try {
          // rename is a successful no-op when both names already refer to
          // one inode. Do not detach either cached node in that case. lstat
          // matters: distinct symlinks to the same target still replace.
          const destination_stats = await lstat(host_path(destination), { bigint: true });
          unchanged =
            source_stats.dev === destination_stats.dev &&
            source_stats.ino === destination_stats.ino;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") filesystem_error(error);
        }
      }
      // Even a no-op must reach the host syscall for source existence and
      // permission checks; equal path strings alone do not establish success.
      await node_call(rename(host_path(source), host_path(destination)));
      if (unchanged) return;

      this.#forget(new_parts);
      this.#nodes.get(old_parts.slice(0, -1).join("/"))?.children.delete(old_parts.at(-1)!);
      const affected = new Set<Node>();
      for (const [key, node] of [...this.#nodes]) {
        if (key === old_parts.join("/") || key.startsWith(`${old_parts.join("/")}/`)) {
          this.#nodes.delete(key);
          const moved_parts = [...new_parts, ...key.split("/").slice(old_parts.length)];
          this.#nodes.set(moved_parts.join("/"), node);
          this.#remember_child(moved_parts, node);
          affected.add(node);
        }
      }
      for (const node of affected) this.#refresh_path(node);
    });
  }

  async link(node: Node, newParent: Node, newName: string) {
    this.#writable();
    await this.#path_operation(async () => {
      const source = await this.#validated_path(this.#parts(node));
      const stats = await node_call(lstat(host_path(source), { bigint: true }));
      if (stats.isDirectory()) throw new FSError("EPERM", "cannot hard-link a directory");
      const parts = [...(await this.#directory_parts(newParent)), valid_name(newName)];
      const destination = await this.#validated_path(parts);
      // Node link uses the source directory entry itself, including symlinks.
      // The Linux caller resolves AT_SYMLINK_FOLLOW before issuing FUSE_LINK.
      await node_call(link(host_path(source), host_path(destination)));
      this.#nodes.set(parts.join("/"), node);
      this.#remember_child(parts, node);
    });
  }

  async access(node: Node, mask: number) {
    await this.#path_operation(async () => {
      if ((await this.#stats(node)).isSymbolicLink()) {
        throw new FSError("ELOOP");
      }
      if (mask & constants.W_OK) this.#writable();
      await node_call(access(host_path(await this.#validated_path(this.#parts(node))), mask));
    });
  }

  async statfs(_node: Node): Promise<FSStat> {
    const stats = await node_call(statfs(host_path(await this.#root_path), { bigint: true }));
    return {
      blocks: stats.blocks,
      blocksFree: stats.bfree,
      blocksAvailable: stats.bavail,
      files: stats.files,
      filesFree: stats.ffree,
      blockSize: Number(stats.bsize),
      fragmentSize: Number(stats.bsize),
      nameLength: 255,
    };
  }
}
