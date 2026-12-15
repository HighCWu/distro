/* SPDX-License-Identifier: MIT */
#ifndef WASYS_WASM_EXEC_MEM_H
#define WASYS_WASM_EXEC_MEM_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define WFRG_MAGIC 0x47524657U /* "WFRG" little-endian */
#define WFRG_VERSION 1U

#define WFRG_TYPE_I32 0x7FU
#define WFRG_TYPE_I64 0x7EU
#define WFRG_TYPE_F32 0x7DU
#define WFRG_TYPE_F64 0x7CU

static inline size_t wfrg_write_fragment(uint8_t *dst,
                                         const uint8_t *params, uint8_t num_params,
                                         const uint8_t *results, uint8_t num_results,
                                         const uint8_t *body, uint32_t body_len) {
  size_t off = 0;
  uint32_t magic = WFRG_MAGIC;
  uint16_t ver = WFRG_VERSION;
  memcpy(dst + off, &magic, 4); off += 4;
  memcpy(dst + off, &ver, 2); off += 2;
  dst[off++] = num_params;
  dst[off++] = num_results;
  if (num_params && params) {
    memcpy(dst + off, params, num_params);
    off += num_params;
  }
  if (num_results && results) {
    memcpy(dst + off, results, num_results);
    off += num_results;
  }
  memcpy(dst + off, &body_len, 4); off += 4;
  if (body_len && body) {
    memcpy(dst + off, body, body_len);
    off += body_len;
  }
  return off;
}

#if defined(__wasm__)
__attribute__((import_module("wasm_exec_mem_v1"), import_name("exec_entry")))
extern uintptr_t wasys_wasm_exec_entry(const void *buf);
#define wasm_exec_entry(fn_type, buf) ((fn_type)wasys_wasm_exec_entry((buf)))
#else
#define wasm_exec_entry(fn_type, buf) ((fn_type)(buf))
#endif

#endif /* WASYS_WASM_EXEC_MEM_H */
