# @wasys-dev/web-devices

Standard MIT-licensed host device bridges for Linux-Wasm and Wasm64 runtimes:

- `./display` (`wasm_display`): shared-memory framebuffer surfaces, input event ring, clipboard, WebGPU presenter, multi-window compositor, and OPFS/HTTP CoW block devices.
- `./audio` (`wasm_audio`): shared-memory PCM ring buffer and WebAudio playback adapter.
- `./gpu` (`wasm_gpu`): batched WebGPU/WebGL2/SoftwareRasterizer and Vulkan-over-WebGPU command-ring executor with SPIR-V/WGSL translation.
- `./wayland`: in-memory Wayland + XDG shell compositor bridge.

All import namespaces bind directly to the host function table objects with zero extra call indirection.
