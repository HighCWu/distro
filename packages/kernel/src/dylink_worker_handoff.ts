// SPDX-License-Identifier: MIT

import type {
  DylinkWorkerSnapshot,
  DylinkWorkerSymbol,
  DylinkWorkerTableSlot,
} from "./dylink_process_worker.ts";

// Private MessagePort representation. One-based string IDs leave zero for
// missing optional fields. Slot indices fit in u32 even for table64 because
// a validated snapshot's table length is bounded by 0xffff_ffff.
interface Rows {
  names: string[];
  functions: Uint32Array<ArrayBuffer>; // name, slot
  table: Uint32Array<ArrayBuffer>; // module, alias; 0,0 for an empty slot
  symbols: Uint32Array<ArrayBuffer>; // name, module, alias, kind, signature, address low/high
}

export interface WorkerHandoff {
  version: 1;
  graph: Omit<DylinkWorkerSnapshot, "symbols" | "main">;
  main: Omit<DylinkWorkerSnapshot["main"], "functionSlots" | "tableSlots">;
  rows: Rows;
}

const kinds = ["function", "global", "tag"] as const;
const HAS_ADDRESS = 4;
const SYMBOL_WORDS = 7;

function encodeRows(snapshot: DylinkWorkerSnapshot): Rows {
  const ids = new Map<string, number>();
  const names: string[] = [];
  const id = (name: string) => {
    const known = ids.get(name);
    if (known !== undefined) return known;
    const next = names.push(name);
    ids.set(name, next);
    return next;
  };
  const { functionSlots, tableSlots } = snapshot.main;
  const functions = new Uint32Array(functionSlots.length * 2);
  let pos = 0;
  for (const [name, slot] of functionSlots) {
    functions[pos++] = id(name);
    functions[pos++] = Number(slot);
  }
  const table = new Uint32Array(tableSlots.length * 2);
  pos = 0;
  for (const entry of tableSlots) {
    if (entry) {
      table[pos] = id(entry.moduleKey);
      table[pos + 1] = id(entry.exportAlias);
    }
    pos += 2;
  }
  const symbols = new Uint32Array(snapshot.symbols.length * SYMBOL_WORDS);
  pos = 0;
  for (const [name, symbol] of snapshot.symbols) {
    symbols[pos++] = id(name);
    symbols[pos++] = id(symbol.moduleKey);
    symbols[pos++] = id(symbol.exportAlias);
    symbols[pos++] = kinds.indexOf(symbol.kind) | (symbol.address === undefined ? 0 : HAS_ADDRESS);
    symbols[pos++] = symbol.signature === undefined ? 0 : id(symbol.signature);
    const address = symbol.address ?? 0n;
    symbols[pos++] = Number(address & 0xffff_ffffn);
    symbols[pos++] = Number(address >> 32n);
  }
  return { names, functions, table, symbols };
}

// Snapshot copies retain these two deeply frozen subgraphs across sibling
// starts. Never cache the top level, which also owns mutable module bytes.
const cache = new WeakMap<
  DylinkWorkerSnapshot["main"],
  {
    symbols: DylinkWorkerSnapshot["symbols"];
    rows: Rows;
  }
>();

/** @internal Only called for a privately validated publication. */
export function encode_worker_handoff(snapshot: DylinkWorkerSnapshot): WorkerHandoff {
  const { main, symbols, ...graph } = snapshot;
  const { functionSlots, tableSlots, ...header } = main;
  let previous = cache.get(main);
  if (!previous || previous.symbols !== symbols) {
    previous = { symbols, rows: encodeRows(snapshot) };
    cache.set(main, previous);
  }
  // Keep reusable bytes private even if the caller transfers the packet.
  const rows = previous.rows;
  return {
    version: 1,
    graph,
    main: header,
    rows: {
      names: rows.names.slice(),
      functions: rows.functions.slice(),
      table: rows.table.slice(),
      symbols: rows.symbols.slice(),
    },
  };
}

/** Decode only the transport layout. ProcessDylink still applies the complete
 * snapshot validation and takes ownership before any graph is installed. */
export function decode_worker_handoff(packet: WorkerHandoff): DylinkWorkerSnapshot {
  if (packet.version !== 1) throw new TypeError("unknown Worker handoff version");
  if (
    "main" in packet.graph ||
    "symbols" in packet.graph ||
    "functionSlots" in packet.main ||
    "tableSlots" in packet.main
  )
    throw new TypeError("conflicting Worker handoff fields");
  const { names, functions, table, symbols } = packet.rows;
  const valid = (data: Uint32Array, width: number) =>
    data instanceof Uint32Array && data.buffer instanceof ArrayBuffer && data.length % width === 0;
  if (
    !Array.isArray(names) ||
    !valid(functions, 2) ||
    !valid(table, 2) ||
    !valid(symbols, SYMBOL_WORDS) ||
    table.length / 2 !== packet.main.tableLength
  )
    throw new TypeError("invalid Worker handoff rows");
  const text = (id: number) => {
    const name = names[id - 1];
    if (!id || id > names.length || typeof name !== "string")
      throw new TypeError("invalid Worker handoff string");
    return name;
  };
  const functionSlots: [string, bigint][] = [];
  for (let i = 0; i < functions.length; i += 2)
    functionSlots.push([text(functions[i]!), BigInt(functions[i + 1]!)]);
  const tableSlots: (DylinkWorkerTableSlot | null)[] = [];
  for (let i = 0; i < table.length; i += 2) {
    const key = table[i]!,
      alias = table[i + 1]!;
    tableSlots.push(key || alias ? { moduleKey: text(key), exportAlias: text(alias) } : null);
  }
  const decoded: [string, DylinkWorkerSymbol][] = [];
  for (let i = 0; i < symbols.length; i += SYMBOL_WORDS) {
    const flags = symbols[i + 3]!;
    const kind = kinds[flags & 3];
    const signature = symbols[i + 4]!;
    const low = symbols[i + 5]!,
      high = symbols[i + 6]!;
    if (flags > 6 || !kind || (!(flags & HAS_ADDRESS) && (low || high)))
      throw new TypeError("invalid Worker handoff symbol");
    decoded.push([
      text(symbols[i]!),
      {
        moduleKey: text(symbols[i + 1]!),
        exportAlias: text(symbols[i + 2]!),
        kind,
        ...(signature ? { signature: text(signature) } : {}),
        ...(flags & HAS_ADDRESS ? { address: (BigInt(high) << 32n) | BigInt(low) } : {}),
      },
    ]);
  }
  return { ...packet.graph, main: { ...packet.main, functionSlots, tableSlots }, symbols: decoded };
}
