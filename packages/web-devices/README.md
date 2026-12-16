# @wasys-dev/web-devices

Standard MIT-licensed host device bridges for Linux-Wasm and Wasm64 runtimes:

- `./display` (`wasm_display_v1`, legacy alias `fex_disp_v1`): shared-memory framebuffer surfaces, input event ring, clipboard, WebGPU presenter, multi-window compositor, and OPFS/HTTP CoW block devices.
- `./audio` (`wasm_audio_v1`, legacy alias `fex_audio_v1`): shared-memory PCM ring buffer and WebAudio playback adapter.
- `./gpu` (`wasm_gpu_v1`, legacy alias `fex_gpu_v1`): batched WebGPU/WebGL2/SoftwareRasterizer and Vulkan-over-WebGPU command-ring executor with SPIR-V/WGSL translation.
- `./wayland`: in-memory Wayland + XDG shell compositor bridge.

Both standard (`wasm_*_v1`) and legacy (`fex_*_v1`) import namespaces reference the exact same function table object with zero extra call indirection.
