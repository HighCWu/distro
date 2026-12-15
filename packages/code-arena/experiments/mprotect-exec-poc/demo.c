/* SPDX-License-Identifier: MIT */
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/mman.h>
#include "wasm_exec_mem.h"

typedef int64_t (*jit_i64_fn)(int64_t);

int main(void) {
  void *buf = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  assert(buf != MAP_FAILED);

#if defined(__wasm__)
  static const uint8_t param_i64 = WFRG_TYPE_I64;
  static const uint8_t res_i64 = WFRG_TYPE_I64;
  /* gen 1: f(x) = x * 3 + 7 */
  static const uint8_t body_gen1[] = {
    0x00,             /* 0 locals */
    0x20, 0x00,       /* local.get 0 */
    0x42, 0x03,       /* i64.const 3 */
    0x7e,             /* i64.mul */
    0x42, 0x07,       /* i64.const 7 */
    0x7c,             /* i64.add */
    0x0b              /* end */
  };
  wfrg_write_fragment((uint8_t *)buf, &param_i64, 1, &res_i64, 1, body_gen1, sizeof(body_gen1));
  assert(mprotect(buf, 4096, PROT_READ | PROT_EXEC) == 0);
  jit_i64_fn fn = wasm_exec_entry(jit_i64_fn, buf);
  assert(fn != NULL);
  assert(fn(10) == 37);

  /* gen 2: RW -> patch -> RX: f(x) = x * 5 + 1 */
  assert(mprotect(buf, 4096, PROT_READ | PROT_WRITE) == 0);
  static const uint8_t body_gen2[] = {
    0x00, 0x20, 0x00, 0x42, 0x05, 0x7e, 0x42, 0x01, 0x7c, 0x0b
  };
  wfrg_write_fragment((uint8_t *)buf, &param_i64, 1, &res_i64, 1, body_gen2, sizeof(body_gen2));
  assert(mprotect(buf, 4096, PROT_READ | PROT_EXEC) == 0);
  fn = wasm_exec_entry(jit_i64_fn, buf);
  assert(fn != NULL);
  assert(fn(10) == 51);
#else
  (void)wasm_exec_entry(jit_i64_fn, buf);
#endif

  assert(munmap(buf, 4096) == 0);
  printf("demo ok\n");
  return 0;
}
