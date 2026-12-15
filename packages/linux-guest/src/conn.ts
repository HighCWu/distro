// Agent transport (legacy v3 and explicit-ABI v4): how bytes travel. Meaning lives in
// syscalls.ts and agent.c.
//
// A session is one pinned vsock connection to the session port plus a pool
// of request lanes. A lane carries strictly serial request/reply exchanges:
// whoever holds it writes one request and reads its reply, so there are no
// frame lengths, request ids, or reply demultiplexing anywhere — message
// sizes are fully determined by the request itself. Concurrency is simply
// the number of lanes in flight.
//
// The session connection carries no requests. It exists because a session
// needs a death signal that cannot be stuck behind a blocked syscall: the
// agent parks a dedicated thread on it, and either side closing it tears the
// session down (agent side: kill and reap every child).

import type { VsockConnection, VsockDevice } from "@wasys-dev/kernel";
import { ProtocolError } from "./abi.ts";
import { Bytes, Struct, U16LE, U32LE } from "@wasys-dev/bytes";

const SESSION_PORT = 1024;
const LANE_PORT = 1025;
const HANDSHAKE_MAGIC = 0x584e4c54; // "TLNX"
const PROTOCOL_VERSION = 3;
export type AgentAbi = "wasm32" | "wasm64";

// Hard cap on concurrent lanes, equal to the agent's limit. The agent creates
// their workers on demand; the veneer's process cap (process.ts) keeps
// worst-case blocked lanes well under this.
const MAX_LANES = 64;

class Handshake extends Struct({
  magic: U32LE,
  version: U16LE,
  reserved: U16LE,
}) {}

/** One strictly serial request/reply channel. Only ever held by one
 *  exchange at a time; see {@link GuestSession.exchange}. */
export interface Lane {
  write(bytes: Uint8Array): Promise<void>;
  /** Read exactly `length` bytes; a short read means the peer vanished
   *  mid-message, which is a wire violation. */
  read(length: number): Promise<Uint8Array>;
}

class VsockLane implements Lane {
  readonly conn: VsockConnection;

  constructor(conn: VsockConnection) {
    this.conn = conn;
  }

  write(bytes: Uint8Array): Promise<void> {
    return this.conn.write(bytes);
  }

  async read(length: number): Promise<Uint8Array> {
    const bytes = await this.conn.readExactly(length);
    if (bytes.byteLength !== length) {
      throw new ProtocolError("guest connection closed mid-message");
    }
    return bytes;
  }
}

async function exchange_handshake(
  conn: VsockConnection,
  version: 3 | 4,
  abi: AgentAbi,
): Promise<void> {
  const bytes = new Bytes(Handshake.size);
  const hello = bytes.alloc(Handshake);
  const tag = version === 3 ? 0 : abi === "wasm64" ? 64 : 32;
  hello.value = { magic: HANDSHAKE_MAGIC, version, reserved: tag };
  await conn.write(bytes.array);
  const echo = await conn.readExactly(Handshake.size);
  if (echo.byteLength !== Handshake.size) {
    throw new ProtocolError("guest connection closed during handshake");
  }
  const reply = new Handshake(echo);
  if (reply.magic !== HANDSHAKE_MAGIC || reply.version !== version || reply.reserved !== tag) {
    throw new ProtocolError("guest handshake echo mismatch");
  }
}

// Transport connection deadlines do not cover stream I/O. Bound both the
// hello write and echo read, including lane admission. A timeout is not an
// ABI rejection and must never satisfy callers expecting ProtocolError.
async function handshake(
  conn: VsockConnection,
  version: 3 | 4,
  abi: AgentAbi,
  timeoutMs = 5000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exchange_handshake(conn, version, abi),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`agent v${version}/${abi} handshake timed out`));
          conn.close();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class GuestSession {
  readonly abi: AgentAbi;
  readonly protocolVersion: 3 | 4;
  #device: VsockDevice;
  #session: VsockConnection;
  #dead: Error | null = null;

  #free: VsockLane[] = [];
  #lane_count = 0;
  #waiters: { resolve: (lane: VsockLane) => void; reject: (error: Error) => void }[] = [];

  private constructor(
    device: VsockDevice,
    session: VsockConnection,
    version: 3 | 4,
    abi: AgentAbi,
  ) {
    this.abi = abi;
    this.protocolVersion = version;
    this.#device = device;
    this.#session = session;
    void this.#watch();
  }

  /** One connect + handshake attempt on the session port; the veneer owns
   *  any readiness retry loop. */
  static async connect(
    device: VsockDevice,
    options?: {
      /** Separate deadlines for transport connection and session handshake; default 5000 ms each. */
      timeoutMs?: number;
      abi?: AgentAbi;
    },
  ): Promise<GuestSession> {
    const abi = options?.abi ?? "wasm32";
    if (abi !== "wasm32" && abi !== "wasm64") throw new RangeError("unsupported agent ABI");
    // Keep existing images working without probing or retrying a rejected
    // session. Explicit ABI selection requires the versioned ABI handshake.
    const version = options?.abi === undefined ? PROTOCOL_VERSION : 4;
    const conn = await device.connect(
      SESSION_PORT,
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
    );
    try {
      await handshake(conn, version, abi, options?.timeoutMs);
    } catch (error) {
      conn.close();
      throw error;
    }
    return new GuestSession(device, conn, version, abi);
  }

  // The session connection is silent after its handshake: EOF is session
  // death, and any payload byte means the two sides disagree about the
  // protocol.
  async #watch(): Promise<void> {
    try {
      const chunk = await this.#session.read();
      this.#die(
        chunk.byteLength === 0
          ? new Error("guest session closed")
          : new ProtocolError("unexpected data on the session connection"),
      );
    } catch (error) {
      this.#die(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #die(error: Error): void {
    if (this.#dead) return;
    this.#dead = error;
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter.reject(error);
    for (const lane of this.#free) lane.conn.close();
    this.#free = [];
    this.#session.close();
    // Lanes checked out by in-flight exchanges close when those exchanges
    // fail against their dead connections and release into #dead handling.
  }

  async #acquire(): Promise<VsockLane> {
    if (this.#dead) throw this.#dead;
    const free = this.#free.pop();
    if (free) return free;
    if (this.#lane_count < MAX_LANES) {
      this.#lane_count++;
      try {
        const conn = await this.#device.connect(LANE_PORT);
        try {
          const lane = new VsockLane(conn);
          await handshake(conn, this.protocolVersion, this.abi);
          if (this.#dead) throw this.#dead;
          return lane;
        } catch (error) {
          conn.close();
          if (error instanceof ProtocolError) this.#die(error);
          throw error;
        }
      } catch (error) {
        this.#lane_count--;
        throw error;
      }
    }
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  #release(lane: VsockLane): void {
    if (this.#dead) {
      lane.conn.close();
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve(lane);
    } else {
      this.#free.push(lane);
    }
  }

  /** Run one request/reply exchange on a pooled lane. `fn` must either leave
   *  the lane untouched or write one request and read its complete reply.
   *  Any exception from `fn` is a wire
   *  violation (semantic errors travel as errno in replies, not exceptions)
   *  and poisons the whole session. */
  async exchange<T>(fn: (lane: Lane) => Promise<T>): Promise<T> {
    const lane = await this.#acquire();
    try {
      const result = await fn(lane);
      this.#release(lane);
      return result;
    } catch (error) {
      this.#die(error instanceof Error ? error : new ProtocolError(String(error)));
      lane.conn.close();
      this.#lane_count--;
      throw error;
    }
  }

  close(): void {
    this.#die(new Error("guest session closed"));
  }
}
