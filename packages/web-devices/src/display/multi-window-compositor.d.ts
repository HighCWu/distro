// SPDX-License-Identifier: MIT

import type { GpuDisplayPresenter } from "./gpu-display-presenter.js";

export interface CompositorWindowEntry {
  readonly handle: number;
  readonly wrapper: unknown;
  readonly titleBar: unknown;
  readonly titleEl: unknown;
  readonly canvas: unknown;
  readonly presenter: GpuDisplayPresenter | null;
  readonly width: number;
  readonly height: number;
  readonly presents: number;
  readonly zIndex: number;
  readonly title: string;
  readonly pixels: Uint8Array | null;
}

export interface MultiWindowCompositor {
  onSurfaceCreate(
    event?: {
      handle: number;
      width: number;
      height: number;
      title?: string;
    } | null,
  ): boolean;
  onSurfacePresent(
    event?: {
      handle: number;
      x?: number;
      y?: number;
      width: number;
      height: number;
      pixels: Uint8Array | Uint8ClampedArray;
    } | null,
  ): boolean;
  onSurfaceTitle(handle: number, title?: string | null): boolean;
  onSurfaceDestroy(event?: { handle: number } | null): boolean;
  focusWindow(handle: number): boolean;
  getActiveHandle(): number | null;
  getWindowCount(): number;
  getWindowIds(): readonly number[];
  readPixels(handle?: number | null): Uint8Array | null;
  getWindow(handle: number): CompositorWindowEntry | undefined;
  destroy(): void;
}

export function createMultiWindowCompositor(options?: {
  container?: { appendChild(child: unknown): void } | null;
  createPresenter?: (args: { canvas: unknown; handle: number }) => GpuDisplayPresenter;
  onFocus?: (event: { handle: number }) => void;
  onClose?: (event: { handle: number }) => void;
}): MultiWindowCompositor;
