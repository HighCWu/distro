/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char dir_tmpl[] = "/tmp/utimensat-futimens-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  char reg_path[PATH_MAX];
  char lnk_path[PATH_MAX];
  snprintf(reg_path, sizeof(reg_path), "%s/target", dir);
  snprintf(lnk_path, sizeof(lnk_path), "%s/symlink", dir);

  int fd = open(reg_path, O_CREAT | O_EXCL | O_RDWR, 0644);
  check_cond(fd >= 0, "open target");
  check_cond(symlink(reg_path, lnk_path) == 0, "symlink");

  struct timespec ts_reg[2] = {
      {.tv_sec = 1700001000, .tv_nsec = 111000000},
      {.tv_sec = 1700002000, .tv_nsec = 222000000},
  };
  check_cond(futimens(fd, ts_reg) == 0, "futimens exact");

  struct stat st;
  check_cond(fstat(fd, &st) == 0, "fstat target");
  check_cond(st.st_atim.tv_sec == 1700001000 &&
                 st.st_mtim.tv_sec == 1700002000,
             "futimens updated atime/mtime");

  struct timespec ts_lnk[2] = {
      {.tv_sec = 1700003000, .tv_nsec = 0},
      {.tv_sec = 1700004000, .tv_nsec = 0},
  };
  check_cond(utimensat(AT_FDCWD, lnk_path, ts_lnk, AT_SYMLINK_NOFOLLOW) == 0,
             "utimensat AT_SYMLINK_NOFOLLOW");

  struct stat lst;
  check_cond(lstat(lnk_path, &lst) == 0, "lstat symlink");
  check_cond(lst.st_atim.tv_sec == 1700003000 &&
                 lst.st_mtim.tv_sec == 1700004000,
             "symlink timestamps updated");
  check_cond(fstat(fd, &st) == 0 && st.st_mtim.tv_sec == 1700002000,
             "target mtime unchanged after AT_SYMLINK_NOFOLLOW");

  struct timespec ts_omit_now[2] = {
      {.tv_sec = 0, .tv_nsec = UTIME_OMIT},
      {.tv_sec = 0, .tv_nsec = UTIME_NOW},
  };
  check_cond(utimensat(AT_FDCWD, reg_path, ts_omit_now, 0) == 0,
             "utimensat UTIME_OMIT + UTIME_NOW");
  check_cond(fstat(fd, &st) == 0, "fstat after UTIME_OMIT/UTIME_NOW");
  check_cond(st.st_atim.tv_sec == 1700001000 &&
                 st.st_mtim.tv_sec > 1700004000,
             "UTIME_OMIT preserved atime and UTIME_NOW advanced mtime");

  close(fd);

  errno = 0;
  check_cond(utimensat(AT_FDCWD, "/tmp/nonexistent-utimensat-xyz",
                       ts_reg, 0) == -1 && errno == ENOENT,
             "utimensat missing path returns ENOENT");
  errno = 0;
  check_cond(futimens(-1, ts_reg) == -1 && errno == EBADF,
             "futimens(-1) returns EBADF");

  check_cond(unlink(lnk_path) == 0, "unlink symlink");
  check_cond(unlink(reg_path) == 0, "unlink target");
  check_cond(rmdir(dir) == 0, "rmdir");

  printf("UTIMENSAT_FUTIMENS_ALL_OK\n");
  return 0;
}
