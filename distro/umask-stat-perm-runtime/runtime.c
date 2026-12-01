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
  char dir_tmpl[] = "/tmp/umask-stat-perm-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  mode_t orig_mask = umask(0027);
  check_cond(umask(0027) == 0027, "umask returns previous 0027");

  char file_path[128];
  snprintf(file_path, sizeof(file_path), "%s/file0666", dir);
  int fd = open(file_path, O_CREAT | O_EXCL | O_RDWR, 0666);
  check_cond(fd >= 0, "open O_CREAT 0666");

  struct stat st;
  check_cond(fstat(fd, &st) == 0, "fstat created file");
  check_cond(S_ISREG(st.st_mode), "S_ISREG");
  check_cond((st.st_mode & 0777) == 0640, "0666 & ~0027 == 0640");

  check_cond(fchmod(fd, 0600) == 0, "fchmod 0600");
  check_cond(fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0600,
             "fstat after fchmod 0600");

  check_cond(fchmod(fd, 0751) == 0, "fchmod 0751");
  check_cond(stat(file_path, &st) == 0 && (st.st_mode & 0777) == 0751,
             "stat after fchmod 0751");
  close(fd);

  umask(0077);
  char sub_dir[128];
  snprintf(sub_dir, sizeof(sub_dir), "%s/sub0777", dir);
  check_cond(mkdir(sub_dir, 0777) == 0, "mkdir 0777 under umask 0077");
  check_cond(stat(sub_dir, &st) == 0 && S_ISDIR(st.st_mode), "S_ISDIR");
  check_cond((st.st_mode & 0777) == 0700, "0777 & ~0077 == 0700");

  umask(orig_mask);
  check_cond(umask(orig_mask) == orig_mask, "umask restored");

  errno = 0;
  check_cond(fchmod(-1, 0644) == -1 && errno == EBADF,
             "fchmod -1 returns EBADF");
  errno = 0;
  check_cond(stat("/tmp/nonexistent-umask-perm-xyz", &st) == -1 &&
                 errno == ENOENT,
             "stat nonexistent returns ENOENT");

  check_cond(rmdir(sub_dir) == 0, "rmdir sub_dir");
  check_cond(unlink(file_path) == 0, "unlink file_path");
  check_cond(rmdir(dir) == 0, "rmdir dir");

  printf("UMASK_STAT_PERM_ALL_OK\n");
  return 0;
}
