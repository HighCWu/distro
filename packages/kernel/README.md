<!-- SPDX-License-Identifier: MIT -->

# `@wasys-dev/kernel`

`@wasys-dev/kernel` runs a Linux kernel compiled to WebAssembly and exposes low-level machine and virtio device APIs.

## Installation

```sh
npm install @wasys-dev/kernel
```

## Documentation

See [linux.tombl.dev](https://linux.tombl.dev/getting-started/).

## API

See the [`@wasys-dev/kernel` reference](https://linux.tombl.dev/reference/kernel/).

### Cancelling worker-device startup

`workerDevice(endpoint, { signal })` accepts an optional AbortSignal while
waiting for the endpoint's ready message. A pre-aborted signal rejects without
starting the port or registering startup listeners. Aborting a pending wait
removes those listeners and preserves the exact abort reason. After readiness,
the signal is detached: aborting it does not close the returned device.

```js
const worker = new Worker("./disk-worker.js", { type: "module" });
try {
  const device = await workerDevice(worker, { signal: AbortSignal.timeout(30_000) });
  // Attach device to a machine; keep worker alive until device.closed settles.
} catch (error) {
  worker.terminate(); // Endpoint ownership remains with the caller.
  throw error;
}
```

Supply any required worker configuration using its protocol before awaiting
readiness. The timeout does not revoke configuration messages already sent,
roll back disk initialization, terminate a Worker, or guarantee resource
cleanup. On cancellation, the endpoint remains the caller's responsibility.
Calls without options retain their existing unbounded readiness wait.

### Releasing an unattached device

`closeDevice(device)` is the public, idempotent cleanup operation for a device
opened before machine startup, including when startup fails before attachment.
Await its result and `device.closed` before releasing storage ownership or
terminating the worker. Backend flush/close failures remain rejections.
The device object itself is opaque and does not have a `.close()` method.

For an attached device, stop its owning machine first and await machine
closure. `closeDevice` neither stops Linux nor syncs its filesystems; it is
not a hot-unplug API or a substitute for a persistence protocol. The caller
still owns and must eventually terminate any Worker or close any MessagePort.
Existing automatic machine cleanup remains unchanged.

## License

The TypeScript and JavaScript sources are available under the MIT license. The published package also contains `vmlinux.wasm`, which remains `GPL-2.0-only WITH Linux-syscall-note`.

Nix-built packages include `linux-build/` with that kernel's final configuration,
original Linux license texts, build input identities and checksums. Verify from
the package root with `sha256sum --check linux-build/SHA256SUMS`. This material
is not a complete corresponding-source archive; distributors still need to
provide the exact applicable sources and build instructions. The syscall
exception does not relicense kernel implementation code as MIT.
