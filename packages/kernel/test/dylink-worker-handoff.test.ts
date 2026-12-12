// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import {
  clone_trusted_dylink_worker_snapshot as clone,
  DylinkWorkerSnapshotError,
  pack_dylink_worker_snapshot as pack,
  prepare_dylink_worker_snapshot as prepare,
  unpack_dylink_worker_snapshot as unpack,
  type DylinkWorkerSnapshot,
} from "../src/dylink_process_worker.ts";
import type { WorkerHandoff } from "../src/dylink_worker_handoff.ts";

function snapshot(width: "i32" | "i64", count = 520): DylinkWorkerSnapshot {
  const alias = "export_λ";
  return {
    version: 1,
    address: width,
    tableAddress: width,
    main: {
      handle: 0n,
      lastMap: 0n,
      cursor: 2n,
      tableLength: 2,
      functionSlots: [[alias, 1n]],
      tableSlots: [null, { moduleKey: "main", exportAlias: alias }],
      addressNames: [],
    },
    files: [],
    groups: [],
    objectGroups: [],
    aliases: [],
    globalOrder: [],
    owners: [],
    ownerNames: [],
    nextOwner: 1,
    symbols: Array.from({ length: count }, (_, i) => [
      "name" + i,
      {
        moduleKey: "main",
        exportAlias: alias,
        ...(i % 3 === 0
          ? { kind: "function" as const, signature: i ? "i32()" : "", address: 0n }
          : i % 3 === 1
            ? {
                kind: "global" as const,
                address: width === "i64" ? 0xffff_ffff_ffff_ffffn : 0xffff_ffffn,
              }
            : { kind: "tag" as const }),
      },
    ]),
  };
}

for (const width of ["i32", "i64"] as const) {
  test(width + " compact replay survives transfer and independent sibling starts", () => {
    const input = snapshot(width);
    assert.equal(pack(input), undefined);
    assert.equal(pack(prepare(snapshot(width, 1))), undefined);
    const original = prepare(input);
    const packet = pack(original)!;
    const { functions, table, symbols } = packet.rows;
    const wire = structuredClone(packet, {
      transfer: [functions.buffer, table.buffer, symbols.buffer],
    });
    assert.equal(symbols.byteLength, 0);
    const decoded = unpack(wire);
    assert.equal(pack(decoded), undefined);
    assert.throws(() => clone(decoded), DylinkWorkerSnapshotError);
    assert.ok(
      Object.isFrozen(decoded.main.tableSlots[1]) && Object.isFrozen(decoded.symbols[0]![1]),
    );
    assert.deepEqual(prepare(decoded), original);
    const sibling = pack(clone(original))!;
    sibling.rows.names.fill("changed");
    sibling.rows.functions.fill(0);
    assert.deepEqual(prepare(unpack(pack(clone(original))!)), original);
    const copy = structuredClone(decoded);
    Object.defineProperty(copy.symbols[0]![1], "kind", { get: () => "function" });
    assert.throws(() => prepare(copy), /accessor/);
  });
}

test("compact replay rejects malformed wire rows before constructing a publication", () => {
  const original = prepare(snapshot("i64"));
  for (const change of [
    (p) => {
      p.rows.table[0] = 1;
    },
    (p) => {
      p.rows.functions[0] = 0xffffffff;
    },
    (p) => {
      p.rows.symbols = p.rows.symbols.slice(1);
    },
    (p) => {
      p.rows.symbols[3] = 8;
    },
    (p) => {
      p.rows.symbols[3] = 0;
      p.rows.symbols[5] = 1;
    },
    (p) => {
      Object.assign(p.rows, { table: new Uint32Array(new SharedArrayBuffer(16)) });
    },
    (p) => {
      Object.assign(p.graph, { symbols: [] });
    },
    (p) => {
      Object.assign(p, { version: 2 });
    },
  ] satisfies ((p: WorkerHandoff) => void)[]) {
    const packet = pack(original)!;
    change(packet);
    assert.throws(() => unpack(packet), TypeError);
  }
});

test("compact rows still require full semantic checks, including uncompressed graph fields", () => {
  const original = prepare(snapshot("i32"));
  for (const [change, reason] of [
    [
      (p) => {
        p.rows.functions[1] = 2;
      },
      /exceeds table length/,
    ],
    [
      (p) => {
        p.rows.symbols[6] = 1;
      },
      /exceeds pointer width/,
    ],
    [
      (p) => {
        p.rows.symbols[7] = p.rows.symbols[0]!;
      },
      /duplicate symbol/,
    ],
    [
      (p) => {
        p.rows.symbols[1] = p.rows.symbols[0]!;
      },
      /unknown module/,
    ],
    [
      (p) => {
        p.rows.table[3] = p.rows.symbols[0]!;
      },
      /unknown main function/,
    ],
    [
      (p) => {
        p.rows.names[p.rows.functions[0]! - 1] = "\0";
      },
      /valid string/,
    ],
    [
      (p) => {
        p.graph.nextOwner = 0;
      },
      /safe integer/,
    ],
  ] satisfies [(p: WorkerHandoff) => void, RegExp][]) {
    const packet = pack(original)!;
    change(packet);
    const decoded = unpack(packet);
    assert.throws(() => prepare(decoded), reason);
    assert.throws(() => prepare(structuredClone(decoded)), reason);
  }
});
