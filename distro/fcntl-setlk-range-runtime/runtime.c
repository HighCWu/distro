/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

static void check_flock_nb(const char *path, int op, int expect_err) {
  int fd2 = open(path, O_RDWR);
  check_cond(fd2 >= 0, "open fd2");
  errno = 0;
  int rc = flock(fd2, op | LOCK_NB);
  int err = errno;
  if (expect_err == 0) {
    check_cond(rc == 0, "flock fd2 LOCK_NB ok");
    check_cond(flock(fd2, LOCK_UN) == 0, "flock fd2 LOCK_UN");
  } else {
    check_cond(rc == -1 && err == expect_err, "flock fd2 contention");
  }
  close(fd2);
}

int main(void) {
  char path[] = "/tmp/fcntl-setlk-range-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");
  check_cond(write(fd, "LOCK_REGION_TEST", 16) == 16, "write seed");

  check_cond(flock(fd, LOCK_EX) == 0, "flock LOCK_EX");
  check_flock_nb(path, LOCK_EX, EWOULDBLOCK);
  check_flock_nb(path, LOCK_SH, EWOULDBLOCK);
  check_cond(flock(fd, LOCK_SH) == 0, "flock LOCK_SH");
  check_flock_nb(path, LOCK_SH, 0);
  check_flock_nb(path, LOCK_EX, EWOULDBLOCK);
  check_cond(flock(fd, LOCK_UN) == 0, "flock LOCK_UN");
  check_flock_nb(path, LOCK_EX, 0);

  struct flock fl = {
      .l_type = F_WRLCK,
      .l_whence = SEEK_SET,
      .l_start = 0,
      .l_len = 128,
  };
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl F_SETLK F_WRLCK [0,128)");

  struct flock mid_unlck = {
      .l_type = F_UNLCK,
      .l_whence = SEEK_SET,
      .l_start = 32,
      .l_len = 32,
  };
  check_cond(fcntl(fd, F_SETLK, &mid_unlck) == 0,
             "fcntl F_UNLCK split [32,64)");

  fl.l_type = F_RDLCK;
  fl.l_start = 0;
  fl.l_len = 128;
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl F_RDLCK [0,128)");

  fl.l_type = F_UNLCK;
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl F_UNLCK [0,128)");

  struct flock probe = {
      .l_type = F_WRLCK,
      .l_whence = SEEK_SET,
      .l_start = 0,
      .l_len = 128,
  };
  check_cond(fcntl(fd, F_GETLK, &probe) == 0 && probe.l_type == F_UNLCK,
             "fcntl F_GETLK sees F_UNLCK");

  errno = 0;
  check_cond(flock(-1, LOCK_EX) == -1 && errno == EBADF,
             "flock(-1) returns EBADF");
  errno = 0;
  check_cond(flock(fd, 0) == -1 && errno == EINVAL,
             "flock(fd, 0) returns EINVAL");
  errno = 0;
  check_cond(fcntl(-1, F_GETLK, &probe) == -1 && errno == EBADF,
             "fcntl(-1, F_GETLK) returns EBADF");

  close(fd);
  check_cond(unlink(path) == 0, "unlink");
  printf("FCNTL_SETLK_RANGE_ALL_OK\n");
  return 0;
}
