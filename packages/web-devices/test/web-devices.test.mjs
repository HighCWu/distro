// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createAudioImports,
  createDisplayImports,
  createGpuImports,
  createWaylandCompositor,
} from "../src/index.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("All @wasys-dev/web-devices .d.ts files match .js exports", async () => {
  let checked = 0;
  for (const sub of ["display", "audio", "gpu", "wayland"]) {
    const dir = path.join(PKG_ROOT, "src", sub);
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith(".d.ts")) continue;
      const base = file.slice(0, -5);
      const jsPath = path.join(dir, `${base}.js`);
      const dtsPath = path.join(dir, file);
      assert.ok(fs.existsSync(jsPath), `Missing .js for ${sub}/${file}`);
      const mod = await import(pathToFileURL(jsPath).href);
      const jsExports = new Set(Object.keys(mod));
      const dts = fs.readFileSync(dtsPath, "utf8");
      const dtsExports = new Set();
      for (const m of dts.matchAll(/^export\s+(?:declare\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
        dtsExports.add(m[1]);
      }
      assert.deepEqual([...jsExports].filter((n) => !dtsExports.has(n)), [], `${sub}/${file} missing JS exports`);
      assert.deepEqual([...dtsExports].filter((n) => !jsExports.has(n)), [], `${sub}/${file} extra DTS exports`);
      checked += 1;
    }
  }
  assert.equal(checked, 15);
});

test("Display, Audio, and GPU bridges share exact function tables across standard and legacy namespaces", () => {
  const memory = new WebAssembly.Memory({ initial: 2n, maximum: 16n, shared: true, address: "i64" });

  const display = createDisplayImports({ memory });
  assert.equal(display.imports.wasm_display_v1, display.imports.fex_disp_v1);
  assert.equal(typeof display.imports.wasm_display_v1.surface_create, "function");
  display.close();

  const audio = createAudioImports({ memory });
  assert.equal(audio.imports.wasm_audio_v1, audio.imports.fex_audio_v1);
  assert.equal(typeof audio.imports.wasm_audio_v1.stream_open, "function");
  audio.close();

  const gpu = createGpuImports({ memory });
  assert.equal(gpu.imports.wasm_gpu_v1, gpu.imports.fex_gpu_v1);
  assert.equal(typeof gpu.imports.wasm_gpu_v1.submit, "function");
  gpu.close();

  const wl = createWaylandCompositor({ memory });
  assert.equal(typeof wl.dispatchInputEvent, "function");
});
