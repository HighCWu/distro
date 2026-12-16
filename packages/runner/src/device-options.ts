// SPDX-License-Identifier: MIT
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
    descriptors.push({ id: trimmed, module: trimmed });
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
