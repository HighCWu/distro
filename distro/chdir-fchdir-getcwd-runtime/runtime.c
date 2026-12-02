/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char orig_cwd[PATH_MAX];
  check_cond(getcwd(orig_cwd, sizeof(orig_cwd)) != NULL, "getcwd initial");

  int orig_fd = open(".", O_RDONLY | O_DIRECTORY);
  check_cond(orig_fd >= 0, "open initial cwd");

  char dir_tmpl[] = "/tmp/chdir-fchdir-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  char sub[PATH_MAX];
  snprintf(sub, sizeof(sub), "%s/nested", dir);
  check_cond(mkdir(sub, 0755) == 0, "mkdir nested");

  check_cond(chdir(sub) == 0, "chdir nested");
  char cur_cwd[PATH_MAX];
  check_cond(getcwd(cur_cwd, sizeof(cur_cwd)) != NULL, "getcwd nested");
  check_cond(strstr(cur_cwd, "/nested") != NULL, "cwd ends with /nested");

  char tiny[4];
  errno = 0;
  check_cond(getcwd(tiny, sizeof(tiny)) == NULL && errno == ERANGE,
             "getcwd small buf returns ERANGE");

  char reg_path[PATH_MAX];
  snprintf(reg_path, sizeof(reg_path), "%s/regular", dir);
  int reg_fd = open(reg_path, O_CREAT | O_EXCL | O_RDWR, 0644);
  check_cond(reg_fd >= 0, "create regular file");

  errno = 0;
  check_cond(chdir(reg_path) == -1 && errno == ENOTDIR,
             "chdir on regular file returns ENOTDIR");
  errno = 0;
  check_cond(fchdir(reg_fd) == -1 && errno == ENOTDIR,
             "fchdir on regular fd returns ENOTDIR");
  close(reg_fd);

  errno = 0;
  check_cond(chdir("/tmp/nonexistent-chdir-xyz") == -1 && errno == ENOENT,
             "chdir missing path returns ENOENT");
  errno = 0;
  check_cond(fchdir(-1) == -1 && errno == EBADF,
             "fchdir(-1) returns EBADF");

  check_cond(fchdir(orig_fd) == 0, "fchdir restore initial cwd");
  char restored[PATH_MAX];
  check_cond(getcwd(restored, sizeof(restored)) != NULL &&
                 strcmp(restored, orig_cwd) == 0,
             "getcwd matches initial cwd after fchdir");
  close(orig_fd);

  check_cond(unlink(reg_path) == 0, "unlink regular");
  check_cond(rmdir(sub) == 0, "rmdir nested");
  check_cond(rmdir(dir) == 0, "rmdir dir");

  printf("CHDIR_FCHDIR_GETCWD_ALL_OK\n");
  return 0;
}
