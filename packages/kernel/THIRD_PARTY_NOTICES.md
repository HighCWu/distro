# Third-Party Notices

## unkernel (`js/core/sound-ring.ts`)

`src/virtio/sound-ring.ts` adapts the lock-free SharedArrayBuffer SPSC PCM and
state-event ring buffer from `pithings/unkernel` (`js/core/sound-ring.ts`).

`src/virtio/vk-formats.ts` and `src/virtio/gpu.ts` adapt the MIT-licensed
VkFormat capability table (`js/core/vk-formats.ts`) and VirtIO-GPU device
protocol (`js/core/virtio-gpu.ts`) from `pithings/unkernel`.

```text
MIT License

Copyright (c) 2026 Pooya Parsa <pooya@pi0.io>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
