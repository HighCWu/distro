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
  char dir_tmpl[] = "/tmp/umask-fchmodat-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  int dfd = open(dir, O_RDONLY | O_DIRECTORY);
  check_cond(dfd >= 0, "open dirfd");

  mode_t orig_mask = umask(0027);
  check_cond(umask(0027) == 0027, "umask returns previous 0027");

  int fd = openat(dfd, "item", O_CREAT | O_EXCL | O_RDWR, 0666);
  check_cond(fd >= 0, "openat O_CREAT 0666");
  close(fd);

  struct stat st;
  check_cond(fstatat(dfd, "item", &st, 0) == 0 && (st.st_mode & 0777) == 0640,
             "0666 & ~0027 == 0640");

  check_cond(fchmodat(dfd, "item", 0751, 0) == 0, "fchmodat dirfd 0751");
  check_cond(fstatat(dfd, "item", &st, 0) == 0 && (st.st_mode & 0777) == 0751,
             "fstatat after fchmodat 0751");

  char full[PATH_MAX];
  snprintf(full, sizeof(full), "%s/item", dir);
  check_cond(fchmodat(AT_FDCWD, full, 0600, 0) == 0,
             "fchmodat AT_FDCWD 0600");
  check_cond(fstatat(AT_FDCWD, full, &st, 0) == 0 &&
                 (st.st_mode & 0777) == 0600,
             "fstatat after fchmodat 0600");

  umask(orig_mask);
  check_cond(umask(orig_mask) == orig_mask, "umask restored");

  errno = 0;
  check_cond(fchmodat(dfd, "missing", 0644, 0) == -1 && errno == ENOENT,
             "fchmodat missing returns ENOENT");
  errno = 0;
  check_cond(fchmodat(-1, "item", 0644, 0) == -1 && errno == EBADF,
             "fchmodat(-1) returns EBADF");

  check_cond(unlinkat(dfd, "item", 0) == 0, "unlinkat item");
  close(dfd);
  check_cond(rmdir(dir) == 0, "rmdir dir");

  printf("UMASK_FCHMODAT_ALL_OK\n");
  return 0;
}
