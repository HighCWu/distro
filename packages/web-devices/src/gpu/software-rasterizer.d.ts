// SPDX-License-Identifier: MIT

export interface SoftwareRasterizerViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DrawTrianglesOptions {
  vertexBytes?: ArrayBufferView | null;
  stride?: number;
  offset?: number;
  first?: number;
  count?: number;
}

export function clearRgbaBuffer(
  fb: ArrayBufferView,
  width: number,
  height: number,
  viewport: SoftwareRasterizerViewport | null | undefined,
  r: number,
  g: number,
  b: number,
  a: number,
): void;

export function drawTrianglesToRgbaBuffer(
  fb: ArrayBufferView,
  width: number,
  height: number,
  viewport: SoftwareRasterizerViewport | null | undefined,
  options?: DrawTrianglesOptions,
): void;
