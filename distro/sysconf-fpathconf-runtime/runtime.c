/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  long page_size = sysconf(_SC_PAGESIZE);
  check_cond(page_size >= 4096 && (page_size & (page_size - 1)) == 0,
             "_SC_PAGESIZE is power of two >= 4096");

  long clk_tck = sysconf(_SC_CLK_TCK);
  check_cond(clk_tck > 0, "_SC_CLK_TCK > 0");

  long open_max = sysconf(_SC_OPEN_MAX);
  check_cond(open_max >= 16, "_SC_OPEN_MAX >= 16");

  errno = 0;
  check_cond(sysconf(-999) == -1 && errno == EINVAL,
             "sysconf(-999) returns EINVAL");

  long name_max = pathconf("/tmp", _PC_NAME_MAX);
  check_cond(name_max >= 14, "pathconf /tmp _PC_NAME_MAX >= 14");

  long path_max = pathconf("/tmp", _PC_PATH_MAX);
  check_cond(path_max >= 256, "pathconf /tmp _PC_PATH_MAX >= 256");

  char tmpl[] = "/tmp/sysconf-fpathconf-XXXXXX";
  int fd = mkstemp(tmpl);
  check_cond(fd >= 0, "mkstemp");

  long fd_name_max = fpathconf(fd, _PC_NAME_MAX);
  check_cond(fd_name_max >= 14, "fpathconf _PC_NAME_MAX >= 14");

  long fd_path_max = fpathconf(fd, _PC_PATH_MAX);
  check_cond(fd_path_max >= 256, "fpathconf _PC_PATH_MAX >= 256");

  errno = 0;
  check_cond(fpathconf(fd, -999) == -1 && errno == EINVAL,
             "fpathconf invalid name returns EINVAL");

  close(fd);
  check_cond(unlink(tmpl) == 0, "unlink");

  errno = 0;
  check_cond(fpathconf(-1, _PC_NAME_MAX) == -1 && errno == EBADF,
             "fpathconf -1 returns EBADF");

  errno = 0;
  check_cond(pathconf("/tmp/nonexistent-sysconf-xyz", _PC_NAME_MAX) == -1 &&
                 errno == ENOENT,
             "pathconf missing path returns ENOENT");

  printf("SYSCONF_FPATHCONF_ALL_OK\n");
  return 0;
}
