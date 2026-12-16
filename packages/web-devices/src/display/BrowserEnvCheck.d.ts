// SPDX-License-Identifier: MIT

export const RECOMMENDED_LINUX_CHROME_FLAGS: string;

export interface WebGpuEnvSnapshot {
  supported: boolean;
  hasAdapter: boolean;
  isFallbackAdapter: boolean;
  hasTextureCompressionBc?: boolean;
  hasTimestampQuery?: boolean;
  vendor: string;
  architecture: string;
  device: string;
  description: string;
}

export interface OpfsEnvSnapshot {
  supported: boolean;
  hasGetDirectory: boolean;
  hasSyncAccessHandle: boolean;
  error: string;
}

export interface WebGl2EnvSnapshot {
  supported: boolean;
  vendor: string;
  renderer: string;
  unmaskedVendor: string;
  unmaskedRenderer: string;
}

export interface AudioEnvSnapshot {
  hasAudioContext: boolean;
  hasAudioWorklet: boolean;
  state: string | null;
}

export interface WorkerGpuBackendSnapshot {
  backend: string;
  detail?: string;
}

export interface BrowserEnvSnapshot {
  userAgent?: string;
  crossOriginIsolated?: boolean;
  hasSharedArrayBuffer?: boolean;
  hasWasm64Shared?: boolean;
  webgpu?: WebGpuEnvSnapshot | null;
  webgl2?: WebGl2EnvSnapshot | null;
  audio?: AudioEnvSnapshot | null;
  opfs?: OpfsEnvSnapshot | null;
  workerGpuBackend?: WorkerGpuBackendSnapshot | null;
}

export interface BrowserEnvOptions {
  requireDisplay?: boolean;
  requireGpu?: boolean;
  requireAudio?: boolean;
  requireOpfs?: boolean;
  timeoutMs?: number;
  workerGpuBackend?: WorkerGpuBackendSnapshot | null;
}

export type BrowserEnvCheckLevel = "ok" | "info" | "warn" | "error";

export interface BrowserEnvCheckEntry {
  code: string;
  level: BrowserEnvCheckLevel;
  title: string;
  detail: string;
}

export interface BrowserEnvReport {
  ok: boolean;
  severity: "ok" | "warn" | "error";
  platform: "linux" | "windows" | "macos" | "other";
  checks: BrowserEnvCheckEntry[];
  warnings: BrowserEnvCheckEntry[];
  errors: BrowserEnvCheckEntry[];
  notes: BrowserEnvCheckEntry[];
  recommendedCommand: string;
  summary: {
    webgpu: string;
    webgpuFeatures: string | null;
    webgl2: string;
    opfs: "ready" | "unavailable" | "unknown";
    crossOriginIsolated: boolean;
    wasm64Shared: boolean;
  };
}

export function isSoftwareRenderer(text: string | null | undefined): boolean;
export function isAngleVulkanRenderer(text: string | null | undefined): boolean;
export function evaluateBrowserEnvironment(
  snapshot: BrowserEnvSnapshot,
  options?: BrowserEnvOptions,
): BrowserEnvReport;
export function probeWebGpu(timeoutMs?: number): Promise<WebGpuEnvSnapshot>;
export function probeOpfs(timeoutMs?: number): Promise<OpfsEnvSnapshot>;
export function probeBrowserEnvironment(
  options?: BrowserEnvOptions,
): Promise<{ snapshot: BrowserEnvSnapshot; report: BrowserEnvReport }>;
export function renderEnvDiagnosticsBanner(
  container: HTMLElement | null | undefined,
  report: BrowserEnvReport | null | undefined,
): void;
