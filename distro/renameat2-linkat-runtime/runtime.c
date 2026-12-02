/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1U << 0)
#endif
#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE (1U << 1)
#endif

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

static void write_file(int dfd, const char *name, const char *text) {
  int fd = openat(dfd, name, O_CREAT | O_EXCL | O_RDWR, 0644);
  check_cond(fd >= 0, "openat create");
  size_t len = strlen(text);
  check_cond(write(fd, text, len) == (ssize_t)len, "write text");
  close(fd);
}

static void read_exact(int dfd, const char *name, const char *expect) {
  int fd = openat(dfd, name, O_RDONLY);
  check_cond(fd >= 0, "openat read");
  char buf[32] = {0};
  size_t len = strlen(expect);
  check_cond(read(fd, buf, sizeof(buf)) == (ssize_t)len, "read len");
  check_cond(memcmp(buf, expect, len) == 0, "read content match");
  close(fd);
}

int main(void) {
  char dir_tmpl[] = "/tmp/renameat2-linkat-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  int dfd = open(dir, O_RDONLY | O_DIRECTORY);
  check_cond(dfd >= 0, "open dirfd");

  write_file(dfd, "alpha", "ALPHA");
  write_file(dfd, "beta", "BETA_");

  errno = 0;
  check_cond(syscall(SYS_renameat2, dfd, "alpha", dfd, "beta",
                     RENAME_NOREPLACE) == -1 && errno == EEXIST,
             "renameat2 RENAME_NOREPLACE existing target returns EEXIST");

  check_cond(syscall(SYS_renameat2, dfd, "alpha", dfd, "beta",
                     RENAME_EXCHANGE) == 0,
             "renameat2 RENAME_EXCHANGE succeeds");
  read_exact(dfd, "alpha", "BETA_");
  read_exact(dfd, "beta", "ALPHA");

  check_cond(symlinkat("alpha", dfd, "sym_a") == 0, "symlinkat sym_a");
  check_cond(linkat(dfd, "sym_a", dfd, "hard_a", AT_SYMLINK_FOLLOW) == 0,
             "linkat AT_SYMLINK_FOLLOW");

  struct stat st_a, st_h;
  check_cond(fstatat(dfd, "alpha", &st_a, 0) == 0, "fstatat alpha");
  check_cond(fstatat(dfd, "hard_a", &st_h, AT_SYMLINK_NOFOLLOW) == 0,
             "fstatat hard_a nofollow");
  check_cond(S_ISREG(st_h.st_mode) && st_h.st_ino == st_a.st_ino &&
                 st_h.st_nlink == 2,
             "AT_SYMLINK_FOLLOW linked target inode with nlink == 2");

  errno = 0;
  check_cond(syscall(SYS_renameat2, dfd, "missing", dfd, "gamma",
                     RENAME_NOREPLACE) == -1 && errno == ENOENT,
             "renameat2 missing src returns ENOENT");
  errno = 0;
  check_cond(linkat(dfd, "missing", dfd, "gamma", 0) == -1 && errno == ENOENT,
             "linkat missing src returns ENOENT");
  errno = 0;
  check_cond(linkat(dfd, "alpha", dfd, "beta", 0) == -1 && errno == EEXIST,
             "linkat existing dst returns EEXIST");

  check_cond(unlinkat(dfd, "hard_a", 0) == 0, "unlinkat hard_a");
  check_cond(unlinkat(dfd, "sym_a", 0) == 0, "unlinkat sym_a");
  check_cond(unlinkat(dfd, "alpha", 0) == 0, "unlinkat alpha");
  check_cond(unlinkat(dfd, "beta", 0) == 0, "unlinkat beta");
  close(dfd);
  check_cond(rmdir(dir) == 0, "rmdir");

  printf("RENAMEAT2_LINKAT_ALL_OK\n");
  return 0;
}
