/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char path[] = "/tmp/preadv2-pwritev2-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  char p1[] = "FIRST_";
  char p2[] = "SECOND";
  struct iovec wv[2] = {
      {.iov_base = p1, .iov_len = 6},
      {.iov_base = p2, .iov_len = 6},
  };
  check_cond(pwritev2(fd, wv, 2, -1, 0) == 12, "pwritev2 off=-1 writes 12");
  check_cond(lseek(fd, 0, SEEK_CUR) == 12, "off=-1 advances file offset");

  char p3[] = "PATCH";
  struct iovec pv[1] = {{.iov_base = p3, .iov_len = 5}};
  check_cond(pwritev2(fd, pv, 1, 6, 0) == 5, "pwritev2 explicit off=6");
  check_cond(lseek(fd, 0, SEEK_CUR) == 12,
             "explicit offset does not mutate file offset");

  char tail[] = "_END";
  struct iovec av[1] = {{.iov_base = tail, .iov_len = 4}};
  check_cond(lseek(fd, 0, SEEK_SET) == 0, "lseek rewind to 0");
  check_cond(pwritev2(fd, av, 1, 0, RWF_APPEND) == 4,
             "pwritev2 RWF_APPEND appends");
  struct stat st;
  check_cond(fstat(fd, &st) == 0 && st.st_size == 16,
             "st_size == 16 after RWF_APPEND");

  char r1[6] = {0}, r2[10] = {0};
  struct iovec rv[2] = {
      {.iov_base = r1, .iov_len = 6},
      {.iov_base = r2, .iov_len = 10},
  };
  check_cond(lseek(fd, 0, SEEK_SET) == 0, "rewind to 0 for preadv2");
  check_cond(preadv2(fd, rv, 2, -1, 0) == 16, "preadv2 off=-1 reads 16");
  check_cond(lseek(fd, 0, SEEK_CUR) == 16,
             "preadv2 off=-1 advances offset to 16");
  check_cond(memcmp(r1, "FIRST_", 6) == 0, "r1 == FIRST_");
  check_cond(memcmp(r2, "PATCHD_END", 10) == 0, "r2 == PATCHD_END");

  char r3[5] = {0};
  struct iovec rv2[1] = {{.iov_base = r3, .iov_len = 5}};
  check_cond(preadv2(fd, rv2, 1, 6, 0) == 5 && memcmp(r3, "PATCH", 5) == 0,
             "preadv2 explicit off=6");
  check_cond(lseek(fd, 0, SEEK_CUR) == 16,
             "preadv2 explicit offset preserves offset");

  errno = 0;
  check_cond(preadv2(-1, rv2, 1, 0, 0) == -1 && errno == EBADF,
             "preadv2(-1) returns EBADF");
  errno = 0;
  check_cond(pwritev2(-1, pv, 1, 0, 0) == -1 && errno == EBADF,
             "pwritev2(-1) returns EBADF");
  errno = 0;
  check_cond(preadv2(fd, rv2, 1, 0, 0x40000000) == -1 &&
                 (errno == EOPNOTSUPP || errno == EINVAL),
             "preadv2 invalid flags returns EOPNOTSUPP/EINVAL");
  errno = 0;
  check_cond(preadv2(fd, rv2, 1, -2, 0) == -1 && errno == EINVAL,
             "preadv2 offset -2 returns EINVAL");

  close(fd);
  check_cond(unlink(path) == 0, "unlink");
  printf("PREADV2_PWRITEV2_ALL_OK\n");
  return 0;
}
