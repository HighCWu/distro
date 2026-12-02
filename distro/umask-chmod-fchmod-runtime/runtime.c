/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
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
  char dir_tmpl[] = "/tmp/umask-chmod-fchmod-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  mode_t orig_mask = umask(0022);
  check_cond(umask(0022) == 0022, "umask returns previous 0022");

  char file_path[128];
  snprintf(file_path, sizeof(file_path), "%s/target", dir);
  int fd = open(file_path, O_CREAT | O_EXCL | O_RDWR, 0666);
  check_cond(fd >= 0, "open O_CREAT 0666");

  struct stat st;
  check_cond(fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0644,
             "0666 & ~0022 == 0644");

  check_cond(chmod(file_path, 0750) == 0, "chmod 0750");
  check_cond(stat(file_path, &st) == 0 && (st.st_mode & 0777) == 0750,
             "stat after chmod 0750");

  check_cond(fchmod(fd, 0600) == 0, "fchmod 0600");
  check_cond(fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0600,
             "fstat after fchmod 0600");

  close(fd);
  umask(orig_mask);
  check_cond(umask(orig_mask) == orig_mask, "umask restored");

  errno = 0;
  check_cond(chmod("/tmp/nonexistent-umask-chmod-xyz", 0644) == -1 &&
                 errno == ENOENT,
             "chmod nonexistent returns ENOENT");
  errno = 0;
  check_cond(fchmod(-1, 0644) == -1 && errno == EBADF,
             "fchmod -1 returns EBADF");

  check_cond(unlink(file_path) == 0, "unlink");
  check_cond(rmdir(dir) == 0, "rmdir");

  printf("UMASK_CHMOD_FCHMOD_ALL_OK\n");
  return 0;
}
