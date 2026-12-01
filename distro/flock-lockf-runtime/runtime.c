/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <unistd.h>
#ifndef __wasm__
#include <sys/wait.h>
#endif

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

static void check_flock_nb_expect(const char *path, int op, int expect_err) {
  int fd2 = open(path, O_RDWR);
  check_cond(fd2 >= 0, "open second fd for flock");
  errno = 0;
  int rc = flock(fd2, op | LOCK_NB);
  int err = errno;
  if (expect_err == 0) {
    check_cond(rc == 0, "second fd flock LOCK_NB succeeds");
    check_cond(flock(fd2, LOCK_UN) == 0, "second fd flock LOCK_UN");
  } else {
    check_cond(rc == -1 && err == expect_err,
               "second fd flock LOCK_NB contention");
  }
  close(fd2);
}

static void check_fcntl_locks(const char *path) {
  int fd = open(path, O_RDWR);
  check_cond(fd >= 0, "open for fcntl lock");

  struct flock fl = {
      .l_type = F_WRLCK,
      .l_whence = SEEK_SET,
      .l_start = 0,
      .l_len = 64,
  };
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl F_SETLK F_WRLCK");

#ifndef __wasm__
  pid_t pid = fork();
  check_cond(pid >= 0, "fork fcntl child");
  if (pid == 0) {
    int cfd = open(path, O_RDWR);
    if (cfd < 0) {
      _exit(2);
    }
    struct flock probe = {
        .l_type = F_WRLCK,
        .l_whence = SEEK_SET,
        .l_start = 16,
        .l_len = 16,
    };
    if (fcntl(cfd, F_GETLK, &probe) != 0 || probe.l_type != F_WRLCK ||
        probe.l_pid <= 0) {
      close(cfd);
      _exit(3);
    }
    errno = 0;
    int rc = fcntl(cfd, F_SETLK, &probe);
    int err = errno;
    close(cfd);
    _exit((rc == -1 && (err == EAGAIN || err == EACCES)) ? 0 : 4);
  }
  int status = 0;
  check_cond(waitpid(pid, &status, 0) == pid, "waitpid fcntl");
  check_cond(WIFEXITED(status) && WEXITSTATUS(status) == 0,
             "child observed F_WRLCK contention");
#endif

  fl.l_type = F_RDLCK;
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl downgrade F_RDLCK");

  fl.l_type = F_UNLCK;
  check_cond(fcntl(fd, F_SETLK, &fl) == 0, "fcntl F_UNLCK");

  struct flock after = {
      .l_type = F_WRLCK,
      .l_whence = SEEK_SET,
      .l_start = 0,
      .l_len = 64,
  };
  check_cond(fcntl(fd, F_GETLK, &after) == 0 && after.l_type == F_UNLCK,
             "fcntl F_GETLK sees F_UNLCK");
  close(fd);
}

int main(void) {
  char path[] = "/tmp/flock-lockf-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");
  check_cond(write(fd, "LOCK_DATA_PAYLOAD", 17) == 17, "write seed");

  check_cond(flock(fd, LOCK_EX) == 0, "flock LOCK_EX");
  check_flock_nb_expect(path, LOCK_EX, EWOULDBLOCK);
  check_flock_nb_expect(path, LOCK_SH, EWOULDBLOCK);

  check_cond(flock(fd, LOCK_SH) == 0, "flock downgrade LOCK_SH");
  check_flock_nb_expect(path, LOCK_SH, 0);
  check_flock_nb_expect(path, LOCK_EX, EWOULDBLOCK);

  check_cond(flock(fd, LOCK_UN) == 0, "flock LOCK_UN");
  check_flock_nb_expect(path, LOCK_EX, 0);

  errno = 0;
  check_cond(flock(-1, LOCK_EX) == -1 && errno == EBADF,
             "flock -1 returns EBADF");
  errno = 0;
  check_cond(flock(fd, 0) == -1 && errno == EINVAL,
             "flock op 0 returns EINVAL");
  close(fd);

  check_fcntl_locks(path);

  check_cond(unlink(path) == 0, "unlink");
  printf("FLOCK_LOCKF_ALL_OK\n");
  return 0;
}
