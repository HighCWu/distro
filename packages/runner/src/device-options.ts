// SPDX-License-Identifier: MIT
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  framebufferPlugin,
  gpuDevice,
  soundDevice,
  type FramebufferPlugin,
  type GpuDevice,
  type SoundDevice,
  type WorkerImportProviderDescriptor,
} from "@wasys-dev/kernel";

export const POSIX_EXEC_WORKER_SPECIFIER = "@wasys-dev/code-arena/posix-exec-worker";

const WORKSPACE_PROVIDER_FALLBACKS: Readonly<Record<string, URL>> = {
  "@wasys-dev/code-arena/posix-exec-worker": new URL(
    "../../code-arena/src/posix-exec-worker-provider.js",
    import.meta.url,
  ),
  "@wasys-dev/code-arena/worker": new URL(
    "../../code-arena/src/worker-imports.js",
    import.meta.url,
  ),
  "@wasys-dev/web-devices/worker": new URL(
    "../../web-devices/src/worker-imports.js",
    import.meta.url,
  ),
};

export function resolveWorkerImportModuleUrl(specifier: string): string {
  if (/^(?:file|https?|data):/i.test(specifier)) {
    return specifier;
  }
  if (specifier.startsWith("/") || specifier.startsWith("./") || specifier.startsWith("../")) {
    return pathToFileURL(resolve(specifier)).href;
  }
  try {
    return import.meta.resolve(specifier);
  } catch {
    const fallback = WORKSPACE_PROVIDER_FALLBACKS[specifier];
    if (fallback && existsSync(fileURLToPath(fallback))) {
      return fallback.href;
    }
    return specifier;
  }
}

export function resolveWorkerImportProviders(options: {
  posixExec?: boolean;
  workerImports?: readonly string[];
}): WorkerImportProviderDescriptor[] | undefined {
  const seen = new Set<string>();
  const descriptors: WorkerImportProviderDescriptor[] = [];
  const pushSpecifier = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    descriptors.push({ id: trimmed, module: resolveWorkerImportModuleUrl(trimmed) });
  };

  if (options.posixExec) {
    pushSpecifier(POSIX_EXEC_WORKER_SPECIFIER);
  }
  for (const spec of options.workerImports ?? []) {
    pushSpecifier(spec);
  }
  return descriptors.length > 0 ? descriptors : undefined;
}

export function createOptionalHeadlessPlugins(options: {
  fbdev?: boolean;
  gpu?: boolean;
  sound?: boolean;
}): Array<FramebufferPlugin | GpuDevice | SoundDevice> {
  const plugins: Array<FramebufferPlugin | GpuDevice | SoundDevice> = [];
  if (options.fbdev) {
    plugins.push(framebufferPlugin());
  }
  if (options.gpu) {
    plugins.push(gpuDevice());
  }
  if (options.sound) {
    plugins.push(soundDevice());
  }
  return plugins;
}
