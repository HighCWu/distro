// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { blockDevice } from "../src/virtio/block.ts";
import { consoleDevice } from "../src/virtio/console.ts";
import { ethernetDevice, ethernetNetwork } from "../src/virtio/net.ts";
import { vsockDevice } from "../src/virtio/vsock.ts";
import { VirtioController, close_virtio_device, virtio_imports } from "../src/virtio/core.ts";
import { serveDevice, workerDevice } from "../src/virtio/remote.ts";
import { read_wasm_dylink, read_wasm_memories, user_memory_import } from "../src/wasm_binary.ts";
import {
  allocate_shared_memory,
  memory_bytes,
  user_module_imports_supported,
  wasm_address_from_number,
  wasm_address_to_number,
  wasm_pointer_to_number,
  wasm_size_to_number,
  wasm_table_get,
  wasm_value_to_number,
  type WasmMemoryDescriptor,
} from "../src/wasm.ts";

test("scalar conversion rejects both signs beyond the exact integer range", () => {
  for (const sign of [-1n, 1n]) {
    const edge = sign * (1n << 53n);
    assert.equal(wasm_value_to_number(edge - sign), Number(edge - sign));
    for (const n of [edge, edge + sign, Number(edge), Number(edge + sign)])
      assert.throws(() => wasm_value_to_number(n), RangeError);
  }
});

function wasm_module(hex: string) {
  return new WebAssembly.Module(
    Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16)),
  );
}

test("cancellation execution import requires the corresponding plain-handler trampoline", () => {
  const string = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const section = (id: number, bytes: number[]) => [id, bytes.length, ...bytes];
  const module = (version: string, kind?: number) =>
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
        ...section(1, [2, 0x60, 0, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0]),
        ...section(2, [1, ...string(version), ...string("abi"), 0, 0]),
        ...section(3, [1, 1]),
        ...section(5, [1, 0, 0]),
        ...(kind === undefined
          ? []
          : section(7, [1, ...string("__wasm_signal_handler_v2"), kind, kind === 0 ? 1 : 0])),
        ...section(10, [1, 2, 0, 0x0b]),
      ]),
    );
  assert.equal(user_module_imports_supported(module("linux_signal_cancel_v1")), false);
  assert.equal(user_module_imports_supported(module("linux_signal_cancel_v1", 2)), false);
  assert.equal(user_module_imports_supported(module("linux_signal_cancel_v1", 0)), true);
  assert.equal(user_module_imports_supported(module("linux_signal_cancel_v2", 0)), false);
});

const memory = new WebAssembly.Memory({
  initial: 1,
  maximum: 1,
  shared: true,
});

function allocator_succeeding_at(successful_maximum: number, attempts: number[]) {
  return (descriptor: WasmMemoryDescriptor) => {
    attempts.push(Number(descriptor.maximum!));
    if (descriptor.maximum !== successful_maximum) throw new RangeError();
    return memory;
  };
}

test("shared memory allocation backs off by halves", () => {
  const attempts: number[] = [];
  const allocated = allocate_shared_memory(100, 1000, allocator_succeeding_at(250, attempts));

  assert.deepEqual(attempts, [1000, 500, 250]);
  assert.strictEqual(allocated.memory, memory);
  assert.equal(allocated.maximum_pages, 250);
});

test("memory64 allocation uses BigInt limits and preserves its address type", () => {
  let descriptor: WasmMemoryDescriptor | undefined;
  const allocated = allocate_shared_memory(
    1,
    8,
    (value) => {
      descriptor = value;
      return new WebAssembly.Memory(value as unknown as WebAssembly.MemoryDescriptor);
    },
    "i64",
  );

  assert.deepEqual(descriptor, {
    initial: 1n,
    maximum: 8n,
    shared: true,
    address: "i64",
  });
  assert.equal(allocated.address, "i64");
  assert.equal(allocated.maximum_pages, 8);
  const grow = allocated.memory.grow as unknown as (delta: bigint) => bigint;
  assert.equal(grow.call(allocated.memory, 0n), 1n);
});

test("Wasm addresses cross the JavaScript boundary without truncation", () => {
  assert.equal(wasm_address_to_number(0x1_0000_0000n), 0x1_0000_0000);
  assert.equal(wasm_address_from_number(0x1_0000_0000, "i64"), 0x1_0000_0000n);
  assert.throws(() => wasm_address_to_number(1n << 54n), RangeError);
});

test("raw i32 pointer registers retain their unsigned bits without relaxing metadata checks", () => {
  for (const [signed, unsigned] of [
    [-0x80000000, 0x80000000],
    [-1, 0xffffffff],
    [0, 0],
    [65534, 65534],
  ] as const)
    assert.equal(wasm_pointer_to_number(signed), unsigned);
  assert.equal(wasm_pointer_to_number(0xffffffff), 0xffffffff);
  assert.equal(wasm_pointer_to_number(0x100000007n), 0x100000007);
  for (const invalid of [-0x80000001, 0x100000000, 0.5, NaN, Infinity, -1n, 1n << 54n])
    assert.throws(() => wasm_pointer_to_number(invalid), RangeError);
  assert.throws(() => wasm_address_to_number(-1), RangeError, "host metadata remains strict");
});

test("raw size_t decoding preserves unsigned bits without narrowing memory64 or host lengths", () => {
  for (const [raw, expected] of [
    [-2147483648, 2147483648],
    [-1, 4294967295],
    [0, 0],
  ] as const)
    assert.equal(wasm_size_to_number(raw), expected);
  assert.equal(wasm_size_to_number(0x100000007n), 0x100000007);
  for (const bad of [-2147483649, 4294967296, 0.5, NaN, -1n, 1n << 54n])
    assert.throws(() => wasm_size_to_number(bad), RangeError);
  assert.throws(() => wasm_address_to_number(-1), RangeError);
});

test("a real Wasm i32 import passes signed pointers that the user-access decoder recovers", () => {
  const string = (value: string) => [value.length, ...new TextEncoder().encode(value)];
  const section = (id: number, bytes: number[]) => [id, bytes.length, ...bytes];
  const module = new WebAssembly.Module(
    new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]),
      ...section(2, [1, ...string("env"), ...string("pointer"), 0, 0]),
      ...section(3, [1, 0]),
      ...section(7, [1, ...string("pass"), 0, 1]),
      ...section(10, [1, 6, 0, 0x20, 0, 0x10, 0, 0x0b]),
    ]),
  );
  let seen = 0,
    decoded = 0;
  const instance = new WebAssembly.Instance(module, {
    env: {
      pointer: (value: number) => {
        seen = value;
        decoded = wasm_pointer_to_number(value);
        return 1;
      },
    },
  });
  for (const unsigned of [0x80000000, 0x80000040, 0xffffffff]) {
    assert.equal((instance.exports.pass as CallableFunction)(unsigned), 1);
    assert.equal(seen, unsigned - 0x100000000);
    assert.equal(decoded, unsigned);
  }
});

test("table64 lookups preserve BigInt indices", () => {
  const table = new WebAssembly.Table({
    element: "anyfunc",
    initial: 1n,
    address: "i64",
  } as unknown as WebAssembly.TableDescriptor);

  assert.equal(wasm_table_get(table, 0n), null);
  assert.throws(() => wasm_table_get(table, 0), /BigInt/);
});

test("the initial size is the floor", () => {
  const attempts: number[] = [];
  const allocated = allocate_shared_memory(100, 1000, allocator_succeeding_at(100, attempts));

  assert.deepEqual(attempts, [1000, 500, 250, 125, 100]);
  assert.equal(allocated.maximum_pages, 100);
});

test("a RangeError at the initial size is propagated", () => {
  const attempts: number[] = [];
  const error = new RangeError("out of memory");

  assert.throws(
    () =>
      allocate_shared_memory(100, 1000, (descriptor) => {
        attempts.push(Number(descriptor.maximum!));
        throw error;
      }),
    (thrown) => thrown === error,
  );
  assert.deepEqual(attempts, [1000, 500, 250, 125, 100]);
});

test("a non-RangeError is propagated without retrying", () => {
  const attempts: number[] = [];
  const error = new TypeError("invalid descriptor");

  assert.throws(
    () =>
      allocate_shared_memory(100, 1000, (descriptor) => {
        attempts.push(Number(descriptor.maximum!));
        throw error;
      }),
    (thrown) => thrown === error,
  );
  assert.deepEqual(attempts, [1000]);
});

test("memory views include growth performed by another worker", async () => {
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 2,
    shared: true,
  });
  const worker = new Worker(
    `
      const { parentPort, workerData } = require("node:worker_threads");
      workerData.grow(1);
      parentPort.postMessage(workerData.buffer.byteLength);
    `,
    { eval: true, workerData: memory },
  );

  try {
    const [worker_length] = await once(worker, "message");
    assert.equal(worker_length, 2 * 0x10000);

    const bytes = memory_bytes(memory, 0x10000);
    assert.equal(bytes?.byteLength, 0x10000);
    assert.equal(memory_bytes(memory, 2 * 0x10000, 1), null);
  } finally {
    await worker.terminate();
  }
});

test("userspace modules may only import the supported host ABI", () => {
  const supported = wasm_module(
    "0061736d0100000001040160000002200203656e76066d656d6f727902030101" +
      "056c696e75780773797363616c6c0000",
  );
  const unsupported = wasm_module(
    "0061736d0100000001040160000002190203656e76066d656d6f727902030101" + "046576696c01660000",
  );

  assert.equal(user_module_imports_supported(supported), true);
  assert.equal(user_module_imports_supported(unsupported), false);
});

test("signal syscall imports are limited to the private ABI, frame, and finish functions", () => {
  const leb = (n: number) => {
    const bytes: number[] = [];
    do {
      let byte = n & 127;
      n = Math.floor(n / 128);
      if (n) byte |= 128;
      bytes.push(byte);
    } while (n);
    return bytes;
  };
  const text = (s: string) => [...leb(s.length), ...new TextEncoder().encode(s)];
  const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
  const module = (namespace: string, lastName: string) =>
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
        ...section(1, [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7e, 1, 0x7f]),
        ...section(2, [
          3,
          ...text(namespace),
          ...text("abi"),
          0,
          0,
          ...text(namespace),
          ...text("frame"),
          0,
          1,
          ...text(namespace),
          ...text(lastName),
          0,
          1,
        ]),
      ]),
    );

  assert.equal(user_module_imports_supported(module("linux_signal_syscall_v1", "finish")), true);
  assert.equal(user_module_imports_supported(module("linux_signal_syscall_v2", "finish")), false);
  assert.equal(user_module_imports_supported(module("linux_signal_syscall_v1", "copy")), false);
});

test("dynamic loader imports are explicitly named and still require the complete bridge", () => {
  const leb = (n: number) => {
    const bytes: number[] = [];
    do {
      let byte = n & 127;
      n = Math.floor(n / 128);
      if (n) byte |= 128;
      bytes.push(byte);
    } while (n);
    return bytes;
  };
  const text = (s: string) => [...leb(s.length), ...new TextEncoder().encode(s)];
  const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
  const module = (feature: string, complete = true, kind = 0) => {
    const names = complete
      ? ["io_v1", "read", "read_release", "origin", "fd", "allocate", "deallocate", "library_path"]
      : [];
    const address_import = feature === "address";
    const type = address_import ? [0x60, 2, 0x7f, 0x7f, 1, 0x7f] : [0x60, 0, 1, 0x7f];
    const body = address_import
      ? [0, 0x20, 0, 0x1a, 0x20, 1, 0x1a, 0x41, 1, 0x0b]
      : [0, 0x41, 1, 0x0b];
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
        ...section(1, [1, ...type]),
        ...section(2, [
          1,
          ...text("linux_dlopen_v1"),
          ...text(feature),
          kind,
          ...(kind === 0 ? [0] : [0x7f, 0]),
        ]),
        ...section(3, [1, 0]),
        ...section(7, [
          names.length,
          ...names.flatMap((name) => [...text("__wasm_dlopen_" + name), 0, kind === 0 ? 1 : 0]),
        ]),
        ...section(10, [1, body.length, ...body]),
      ]),
    );
  };
  assert.equal(user_module_imports_supported(module("link_map_abi")), true);
  assert.equal(user_module_imports_supported(module("address")), true);
  assert.equal(user_module_imports_supported(module("link_map_abi", false)), false);
  assert.equal(user_module_imports_supported(module("link_map_abi", true, 3)), false);
  assert.equal(user_module_imports_supported(module("link_map_abi_v2")), false);
  assert.equal(user_module_imports_supported(module("address_v2")), false);
});

test("userspace memory must match the kernel address width", () => {
  const memory32 = Uint8Array.from(
    "0061736d0100000002100103656e76066d656d6f727902030101".match(/../g)!,
    (byte) => Number.parseInt(byte, 16),
  );
  const memory64 = Uint8Array.from(
    "0061736d0100000002100103656e76066d656d6f727902070101".match(/../g)!,
    (byte) => Number.parseInt(byte, 16),
  );

  assert.equal(user_memory_import(read_wasm_memories(memory32), "i32")?.type.address, "i32");
  assert.equal(user_memory_import(read_wasm_memories(memory64), "i64")?.type.address, "i64");
  assert.equal(user_memory_import(read_wasm_memories(memory32), "i64"), null);
  assert.equal(user_memory_import(read_wasm_memories(memory64), "i32"), null);
});

test("u32 LEB decoding preserves wasm metadata values and error precedence", () => {
  const encode_u32 = (value: number) => {
    const encoded: number[] = [];
    do {
      let byte = value % 0x80;
      value = Math.floor(value / 0x80);
      if (value !== 0) byte |= 0x80;
      encoded.push(byte);
    } while (value !== 0);
    return encoded;
  };
  const section = (id: number, payload: number[]) => [
    id,
    ...encode_u32(payload.length),
    ...payload,
  ];
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const dylink_name = [...new TextEncoder().encode("dylink.0")];
  const dylink_module = (memory_size: number[], include_other_fields = true) => {
    const other_fields = include_other_fields ? [0, 0, 0] : [];
    const memory_info = [
      1,
      ...encode_u32(memory_size.length + other_fields.length),
      ...memory_size,
      ...other_fields,
    ];
    return new WebAssembly.Module(
      new Uint8Array([
        ...header,
        ...section(0, [...encode_u32(dylink_name.length), ...dylink_name, ...memory_info]),
      ]),
    );
  };

  for (const [value, encoding] of [
    [0, [0]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [0x8000_0000, [0x80, 0x80, 0x80, 0x80, 0x08]],
    [0xffff_ffff, [0xff, 0xff, 0xff, 0xff, 0x0f]],
    [0, [0x80, 0x80, 0x80, 0x80, 0x00]], // Legal five-byte non-short encoding.
  ] as const) {
    assert.equal(read_wasm_dylink(dylink_module([...encoding]))?.memorySize, value);
  }

  assert.throws(() => read_wasm_dylink(dylink_module([0x80], false)), {
    name: "WasmParseError",
    message: "unexpected end of module at byte 3",
  });
  assert.throws(() => read_wasm_dylink(dylink_module([0xff, 0xff, 0xff, 0xff, 0x10], false)), {
    name: "WasmParseError",
    message: "u32 LEB128 overflows at byte 7",
  });
  assert.throws(
    () => read_wasm_dylink(dylink_module([0x80, 0x80, 0x80, 0x80, 0x80, 0x00], false)),
    { name: "WasmParseError", message: "u32 LEB128 is too long at byte 7" },
  );

  const text = (value: string) => {
    const bytes = [...new TextEncoder().encode(value)];
    return [...encode_u32(bytes.length), ...bytes];
  };
  const memory_limit = 0x1_0000;
  const valid_memory32 = new Uint8Array([
    ...header,
    ...section(2, [
      1,
      ...text("env"),
      ...text("memory"),
      2,
      1,
      ...encode_u32(memory_limit),
      ...encode_u32(memory_limit),
    ]),
  ]);
  assert.deepEqual(read_wasm_memories(valid_memory32).imports[0]?.type, {
    address: "i32",
    minimum: BigInt(memory_limit),
    maximum: BigInt(memory_limit),
    shared: false,
  });

  // A claimed four-gigabyte section is rejected by the existing span bounds;
  // the parser does not allocate according to the u32 length.
  assert.throws(
    () => read_wasm_memories(new Uint8Array([...header, 2, 0xff, 0xff, 0xff, 0xff, 0x0f])),
    { name: "WasmParseError", message: "span extends past its section at byte 14" },
  );
});

test("closing an Ethernet network drops traffic from attached ports", async () => {
  const network = ethernetNetwork();
  let received = 0;
  const sender = network.addPort(() => {});
  network.addPort(() => {
    received += 1;
  });
  const frame = Uint8Array.from([
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x08, 0x00,
  ]);

  await sender.send(frame);
  assert.equal(received, 1);

  network.close();
  await sender.send(frame);
  assert.equal(received, 1);
  assert.throws(() => network.addPort(() => {}));
});

test("virtio-net preserves pending frames but drops receive chains on reset", async () => {
  const network = ethernetNetwork();
  const device = ethernetDevice(network, {
    macAddress: [0x02, 0, 0, 0, 0, 1],
  });
  const sender = network.addPort(() => {});
  const net_memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const imports = virtio_imports({
    memory: net_memory,
    devices: [device],
    trigger_irq() {},
    on_error(error) {
      throw error;
    },
  });
  const queue_receive = (ring: number, address: number) => {
    const descriptor = new DataView(net_memory.buffer, ring, 16);
    descriptor.setBigUint64(0, BigInt(address), true);
    descriptor.setUint32(8, 64, true);
    descriptor.setUint16(12, 0, true);
    descriptor.setUint16(14, (1 << 7) | (1 << 1), true);
  };

  queue_receive(0, 64);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);
  imports.reset(0);
  imports.disable_vring(0, 0);

  const frame = Uint8Array.from([0x02, 0, 0, 0, 0, 1, 0x02, 0, 0, 0, 0, 2, 0x08, 0x00]);
  await sender.send(frame);
  assert.deepEqual([...new Uint8Array(net_memory.buffer, 64, 26)], Array(26).fill(0));

  queue_receive(128, 256);
  imports.enable_vring(0, 0, 1, 128, 2);
  imports.notify(0, 0);
  await Promise.resolve();
  assert.deepEqual([...new Uint8Array(net_memory.buffer, 256 + 12, frame.byteLength)], [...frame]);

  sender.close();
  await close_virtio_device(device);
  network.close();
});

test("virtio block reports a short caller-buffer read as IOERR", async () => {
  const block_memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const device = blockDevice({
    capacity: 512,
    read(_offset, target) {
      target.fill(0xaa);
      return target.byteLength - 1;
    },
  });
  const interrupted = Promise.withResolvers<void>();
  const imports = virtio_imports({
    memory: block_memory,
    devices: [device],
    trigger_irq() {
      interrupted.resolve();
    },
    on_error(error) {
      interrupted.reject(error);
    },
  });
  const descriptor = (index: number, address: number, length: number, flags: number) => {
    const view = new DataView(block_memory.buffer, index * 16, 16);
    view.setBigUint64(0, BigInt(address), true);
    view.setUint32(8, length, true);
    view.setUint16(14, flags, true);
  };
  const available = 1 << 7;
  const next = 1;
  const writable = 1 << 1;
  descriptor(0, 128, 16, available | next);
  descriptor(1, 256, 512, available | next | writable);
  descriptor(2, 1024, 1, available | writable);
  new Uint8Array(block_memory.buffer, 1024, 1)[0] = 0xff;

  imports.enable_vring(0, 0, 4, 0, 1);
  imports.notify(0, 0);
  await interrupted.promise;

  assert.equal(new Uint8Array(block_memory.buffer, 1024, 1)[0], 1);
  await close_virtio_device(device);
});

test("console input is held until the guest opens its port", async () => {
  const console_memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  let input_controller!: ReadableStreamDefaultController<Uint8Array>;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      input_controller = controller;
    },
  });
  const output: string[] = [];
  const device = consoleDevice(
    input,
    new WritableStream({
      write(chunk) {
        output.push(new TextDecoder().decode(chunk));
      },
    }),
  );
  const delivered = Promise.withResolvers<void>();
  const imports = virtio_imports({
    memory: console_memory,
    devices: [device],
    trigger_irq() {
      delivered.resolve();
    },
    on_error(error) {
      throw error;
    },
  });

  // A packed vring with one receive descriptor (at 64, length 4) that is not
  // yet available: the guest console port is not open.
  const descriptor = new DataView(console_memory.buffer);
  descriptor.setBigUint64(0, 64n, true);
  descriptor.setUint32(8, 4, true);
  descriptor.setUint16(12, 0, true);
  descriptor.setUint16(14, 0, true);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);

  // The host writes "hi" before the guest opens /dev/hvc0, and the input
  // handler runs while the descriptor is still unavailable.
  input_controller.enqueue(new TextEncoder().encode("hi"));
  await Promise.resolve();

  // Linux resets the device while probing it. The old descriptor must be
  // discarded, while input queued by the host survives for the replacement
  // queue that represents the opened console port.
  imports.reset(0);
  imports.disable_vring(0, 0);
  const replacement_ring = 128;
  const replacement = new DataView(console_memory.buffer, replacement_ring, 16);
  replacement.setBigUint64(0, 256n, true);
  replacement.setUint32(8, 4, true);
  replacement.setUint16(12, 0, true);
  replacement.setUint16(14, (1 << 7) | (1 << 1), true);
  imports.enable_vring(0, 0, 1, replacement_ring, 1);
  imports.notify(0, 0);
  assert.deepEqual(
    [...new Uint8Array(console_memory.buffer, 256, 2)],
    [0, 0],
    "input remains queued until the guest console can consume it",
  );

  const output_ring = 384;
  const output_address = 512;
  new Uint8Array(console_memory.buffer, output_address, 5).set(new TextEncoder().encode("ready"));
  const output_descriptor = new DataView(console_memory.buffer, output_ring, 16);
  output_descriptor.setBigUint64(0, BigInt(output_address), true);
  output_descriptor.setUint32(8, 5, true);
  output_descriptor.setUint16(12, 0, true);
  output_descriptor.setUint16(14, 1 << 7);
  imports.enable_vring(0, 1, 1, output_ring, 2);
  imports.notify(0, 1);
  const undelivered = new Promise((resolve) => setTimeout(resolve, 50));
  await Promise.race([delivered.promise, undelivered]);

  assert.deepEqual([...new Uint8Array(console_memory.buffer, 64, 2)], [0, 0]);
  const buffer = new Uint8Array(console_memory.buffer, 256, 4);
  assert.deepEqual(
    [...buffer.slice(0, 2)],
    [0x68, 0x69],
    "input must be held until the console port opens",
  );
  input_controller.close();
  await close_virtio_device(device);
});

test("virtio-vsock drops guest buffers and connections on reset", async () => {
  const device = vsockDevice();
  const vsock_memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const imports = virtio_imports({
    memory: vsock_memory,
    devices: [device],
    trigger_irq() {},
    on_error(error) {
      throw error;
    },
  });
  const descriptor = new DataView(vsock_memory.buffer, 0, 16);
  descriptor.setBigUint64(0, 64n, true);
  descriptor.setUint32(8, 64, true);
  descriptor.setUint16(12, 0, true);
  descriptor.setUint16(14, (1 << 7) | (1 << 1), true);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);
  imports.reset(0);

  const connecting = device.connect(1024, { timeoutMs: 5000 });
  await Promise.resolve();
  assert.deepEqual([...new Uint8Array(vsock_memory.buffer, 64, 64)], Array(64).fill(0));
  imports.reset(0);
  await assert.rejects(connecting, /vsock device reset while connecting/);
  await close_virtio_device(device);
});

test("virtio reset invalidates stale chains and pending notifications", async () => {
  const reset_memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const work = Promise.withResolvers<void>();
  let notifications = 0;
  let resets = 0;
  let interrupts = 0;
  let complete_stale_chain!: () => void;
  const controller = new VirtioController(
    { deviceId: 1 },
    {
      queues: [
        async (queue) => {
          notifications += 1;
          const [chain] = queue;
          assert(chain);
          if (notifications === 1) {
            const [buffer] = chain;
            assert(buffer?.writable);
            complete_stale_chain = () => {
              buffer.array[0] = 0xaa;
              chain.release(1);
            };
            await work.promise;
          } else {
            chain.release(1);
          }
        },
      ],
      reset() {
        resets += 1;
      },
    },
  );
  const imports = virtio_imports({
    memory: reset_memory,
    devices: [controller.device],
    trigger_irq() {
      interrupts += 1;
    },
    on_error(error) {
      throw error;
    },
  });
  const queue_descriptor = (ring: number, address: number) => {
    const descriptor = new DataView(reset_memory.buffer, ring, 16);
    descriptor.setBigUint64(0, BigInt(address), true);
    descriptor.setUint32(8, 1, true);
    descriptor.setUint16(12, 0, true);
    descriptor.setUint16(14, (1 << 7) | (1 << 1), true);
    return descriptor;
  };

  const stale_descriptor = queue_descriptor(0, 64);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);
  imports.notify(0, 0);
  assert.equal(notifications, 1);

  imports.reset(0);
  assert.equal(resets, 1);
  // Linux deletes each queue after resetting the device. This must remain
  // harmless even though reset already invalidated and detached the queue.
  imports.disable_vring(0, 0);
  complete_stale_chain();
  await Promise.resolve();
  assert.equal(new Uint8Array(reset_memory.buffer, 64, 1)[0], 0);
  assert.equal(stale_descriptor.getUint32(8, true), 1);
  assert.equal(stale_descriptor.getUint16(14, true), (1 << 7) | (1 << 1));
  assert.equal(interrupts, 0);

  work.resolve();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(notifications, 1, "reset discarded the coalesced old kick");

  const restored_descriptor = queue_descriptor(128, 192);
  imports.enable_vring(0, 0, 1, 128, 2);
  imports.notify(0, 0);
  for (let i = 0; i < 10; i++) {
    if (restored_descriptor.getUint16(14, true) & (1 << 15)) break;
    await Promise.resolve();
  }
  assert.equal(notifications, 2);
  assert.equal(restored_descriptor.getUint32(8, true), 1);
  assert.notEqual(restored_descriptor.getUint16(14, true) & (1 << 15), 0);
  await Promise.resolve();
  assert.equal(interrupts, 1);
});

test("a remote virtio worker owns chains but the main thread publishes completions", async () => {
  const remote_memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const first_chain = Promise.withResolvers<{
    array: Uint8Array;
    release(written: number): void;
  }>();
  const stale_chain = Promise.withResolvers<{
    array: Uint8Array;
    release(written: number): void;
  }>();
  let notifications = 0;
  let resets = 0;
  let closes = 0;
  const controller = new VirtioController(
    { deviceId: 2, config: Uint8Array.of(7) },
    {
      queues: [
        (queue) => {
          const [chain] = queue;
          assert(chain);
          const [buffer] = chain;
          assert(buffer?.writable);
          notifications += 1;
          (notifications === 1 ? first_chain : stale_chain).resolve({
            array: buffer.array,
            release: (written) => chain.release(written),
          });
        },
      ],
      reset() {
        resets += 1;
      },
      close() {
        closes += 1;
      },
    },
  );
  const channel = new MessageChannel();
  serveDevice(channel.port1, controller.device);
  const device = await workerDevice(channel.port2);
  const interrupts: number[] = [];
  const errors: unknown[] = [];
  const imports = virtio_imports({
    memory: remote_memory,
    devices: [device],
    trigger_irq: (irq) => interrupts.push(irq),
    on_error: (error) => errors.push(error),
  });
  const queue_descriptor = (ring: number, address: number) => {
    const descriptor = new DataView(remote_memory.buffer, ring, 16);
    descriptor.setBigUint64(0, BigInt(address), true);
    descriptor.setUint32(8, 1, true);
    descriptor.setUint16(12, 0, true);
    descriptor.setUint16(14, (1 << 7) | (1 << 1), true);
    return descriptor;
  };

  const config_address = 256;
  imports.setup(0, 3, config_address, 1);
  assert.equal(new Uint8Array(remote_memory.buffer, config_address, 1)[0], 7);

  const descriptor = queue_descriptor(0, 64);
  imports.enable_vring(0, 0, 1, 0, 5);
  imports.notify(0, 0);
  const first = await first_chain.promise;
  first.array[0] = 0xaa;
  first.release(1);
  await new Promise<void>((resolve) => {
    const check = () => (interrupts.length ? resolve() : setTimeout(check, 0));
    check();
  });
  assert.equal(new Uint8Array(remote_memory.buffer, 64, 1)[0], 0xaa);
  assert.equal(descriptor.getUint32(8, true), 1);
  assert.equal(descriptor.getUint16(14, true), (1 << 15) | (1 << 7) | (1 << 1));
  assert.deepEqual(interrupts, [5]);

  controller.updateConfig(Uint8Array.of(9));
  await new Promise<void>((resolve) => {
    const check = () => (interrupts.includes(3) ? resolve() : setTimeout(check, 0));
    check();
  });
  assert.equal(new Uint8Array(remote_memory.buffer, config_address, 1)[0], 9);

  queue_descriptor(128, 192);
  imports.enable_vring(0, 0, 1, 128, 6);
  imports.notify(0, 0);
  const stale = await stale_chain.promise;
  imports.reset(0);
  stale.array[0] = 0xbb;
  stale.release(1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(new Uint8Array(remote_memory.buffer, 192, 1)[0], 0);
  assert.deepEqual(interrupts, [5, 3]);
  assert.equal(resets, 1);
  assert.deepEqual(errors, []);

  await close_virtio_device(device);
  assert.equal(closes, 1);
  channel.port1.close();
  channel.port2.close();
});

test("an unattached remote virtio device can be closed", async () => {
  let closes = 0;
  const served = blockDevice({
    capacity: 512,
    read: (_offset, target) => target.byteLength,
    close() {
      closes += 1;
    },
  });
  const channel = new MessageChannel();
  serveDevice(channel.port1, served);
  const device = await workerDevice(channel.port2);

  await close_virtio_device(device);
  assert.equal(closes, 1);
  channel.port1.close();
  channel.port2.close();
});

test("a worker-device failure after ready is observed before attachment", async () => {
  const served = blockDevice({
    capacity: 512,
    read: (_offset, target) => target.byteLength,
  });
  const channel = new MessageChannel();
  serveDevice(channel.port1, served);
  const device = await workerDevice(channel.port2);

  channel.port1.postMessage({
    type: "error",
    error: { name: "Error", message: "worker failed after ready" },
  });
  await assert.rejects(device.closed, /worker failed after ready/);
  await assert.rejects(close_virtio_device(device), /worker failed after ready/);

  await close_virtio_device(served);
  channel.port1.close();
  channel.port2.close();
});

test("workerDevice accepts a Node Worker endpoint", async () => {
  const worker = new Worker(
    `
      const { parentPort } = require("node:worker_threads");
      parentPort.postMessage({
        type: "ready",
        device_id: 4,
        features: 0n,
        config: new Uint8Array(),
        queues: 0,
      });
      parentPort.on("message", (message) => {
        if (message.type === "close") parentPort.postMessage({ type: "closed" });
      });
    `,
    { eval: true },
  );
  try {
    const device = await workerDevice(worker);
    await close_virtio_device(device);
  } finally {
    await worker.terminate();
  }
});

test("virtio close drains active queue work before one-time cleanup", async () => {
  const work = Promise.withResolvers<void>();
  let notifications = 0;
  let closes = 0;
  const controller = new VirtioController(
    { deviceId: 1 },
    {
      queues: [
        async () => {
          notifications += 1;
          await work.promise;
        },
      ],
      close() {
        closes += 1;
      },
    },
  );
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const imports = virtio_imports({
    memory,
    devices: [controller.device],
    trigger_irq() {},
    on_error(error) {
      throw error;
    },
  });
  const descriptor = new DataView(memory.buffer);
  descriptor.setBigUint64(0, 64n, true);
  descriptor.setUint32(8, 1, true);
  descriptor.setUint16(12, 0, true);
  descriptor.setUint16(14, 1 << 7, true);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);

  assert.equal(notifications, 1);
  const closing = close_virtio_device(controller.device);
  assert.strictEqual(close_virtio_device(controller.device), closing);
  let settled = false;
  void closing.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(closes, 0);

  work.resolve();
  await closing;
  assert.equal(closes, 1);
  imports.notify(0, 0);
  await Promise.resolve();
  assert.equal(notifications, 1);
});

test("virtio close reports driver cleanup failure exactly once", async () => {
  const error = new Error("cleanup failed");
  let closes = 0;
  const controller = new VirtioController(
    { deviceId: 1 },
    {
      queues: [],
      close() {
        closes += 1;
        throw error;
      },
    },
  );

  const closing = close_virtio_device(controller.device);
  await assert.rejects(closing, (thrown) => thrown === error);
  await assert.rejects(close_virtio_device(controller.device), (thrown) => thrown === error);
  assert.equal(closes, 1);
});

test("virtio tracks a handler before it can reentrantly close", async () => {
  const work = Promise.withResolvers<void>();
  let closes = 0;
  let controller!: VirtioController;
  controller = new VirtioController(
    { deviceId: 1 },
    {
      queues: [
        () => {
          controller.close();
          return work.promise;
        },
      ],
      close() {
        closes += 1;
      },
    },
  );
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const imports = virtio_imports({
    memory,
    devices: [controller.device],
    trigger_irq() {},
    on_error(error) {
      throw error;
    },
  });
  const descriptor = new DataView(memory.buffer);
  descriptor.setBigUint64(0, 64n, true);
  descriptor.setUint32(8, 1, true);
  descriptor.setUint16(12, 0, true);
  descriptor.setUint16(14, 1 << 7, true);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);

  const closing = close_virtio_device(controller.device);
  await Promise.resolve();
  assert.equal(closes, 0);
  work.resolve();
  await closing;
  assert.equal(closes, 1);
});

test("virtio stop can unblock a handler before final cleanup", async () => {
  const work = Promise.withResolvers<void>();
  const events: string[] = [];
  const controller = new VirtioController(
    { deviceId: 1 },
    {
      queues: [
        async () => {
          events.push("notify");
          await work.promise;
        },
      ],
      stop() {
        events.push("stop");
        work.resolve();
      },
      close() {
        events.push("close");
      },
    },
  );
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  const imports = virtio_imports({
    memory,
    devices: [controller.device],
    trigger_irq() {},
    on_error(error) {
      throw error;
    },
  });
  const descriptor = new DataView(memory.buffer);
  descriptor.setBigUint64(0, 64n, true);
  descriptor.setUint32(8, 1, true);
  descriptor.setUint16(12, 0, true);
  descriptor.setUint16(14, 1 << 7, true);
  imports.enable_vring(0, 0, 1, 0, 1);
  imports.notify(0, 0);

  await close_virtio_device(controller.device);
  assert.deepEqual(events, ["notify", "stop", "close"]);
});
