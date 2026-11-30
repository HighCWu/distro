#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static pid_t do_fork(void) {
#ifdef __wasm__
  return (pid_t)syscall(SYS_clone, (long)SIGCHLD, 0L, 0L, 0L, 0L);
#else
  return fork();
#endif
}

static int write_all(int fd, const void *buf, size_t len) {
  const char *p = (const char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, p + off, len - off);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return -1;
    }
    off += (size_t)n;
  }
  return 0;
}

static int read_all(int fd, void *buf, size_t len) {
  char *p = (char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, p + off, len - off);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return -1;
    }
    if (n == 0)
      return -1;
    off += (size_t)n;
  }
  return 0;
}

static int check_prctl_name(void) {
  char orig[16];
  char buf[16];

  memset(orig, 0, sizeof(orig));
  if (prctl(PR_GET_NAME, orig, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_NAME orig)");
    return -1;
  }

  if (prctl(PR_SET_NAME, "subreaper-t", 0L, 0L, 0L) != 0) {
    perror("prctl(PR_SET_NAME short)");
    return -1;
  }
  memset(buf, 0, sizeof(buf));
  if (prctl(PR_GET_NAME, buf, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_NAME short)");
    return -1;
  }
  if (strcmp(buf, "subreaper-t") != 0) {
    fprintf(stderr, "PR_GET_NAME short mismatch: '%s'\n", buf);
    return -1;
  }

  if (prctl(PR_SET_NAME, "0123456789abcdef_extra", 0L, 0L, 0L) != 0) {
    perror("prctl(PR_SET_NAME long)");
    return -1;
  }
  memset(buf, 0, sizeof(buf));
  if (prctl(PR_GET_NAME, buf, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_NAME long)");
    return -1;
  }
  if (strcmp(buf, "0123456789abcde") != 0) {
    fprintf(stderr, "PR_GET_NAME trunc mismatch: '%s'\n", buf);
    return -1;
  }

  if (prctl(PR_SET_NAME, orig, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_SET_NAME restore)");
    return -1;
  }
  return 0;
}

static int check_subreaper(void) {
  int flag = -1;
  if (prctl(PR_GET_CHILD_SUBREAPER, &flag, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_CHILD_SUBREAPER init)");
    return -1;
  }
  if (flag != 0) {
    fprintf(stderr, "expected initial subreaper=0, got %d\n", flag);
    return -1;
  }

  if (prctl(PR_SET_CHILD_SUBREAPER, 1L, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_SET_CHILD_SUBREAPER 1)");
    return -1;
  }
  flag = -1;
  if (prctl(PR_GET_CHILD_SUBREAPER, &flag, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_CHILD_SUBREAPER 1)");
    return -1;
  }
  if (flag != 1) {
    fprintf(stderr, "expected subreaper=1, got %d\n", flag);
    return -1;
  }

  pid_t parent_pid = getpid();
  int gc_pid_pipe[2];
  int sync_pipe[2];
  if (pipe(gc_pid_pipe) != 0 || pipe(sync_pipe) != 0) {
    perror("pipe");
    return -1;
  }

  pid_t mid_pid = do_fork();
  if (mid_pid < 0) {
    perror("fork mid");
    return -1;
  }

  if (mid_pid == 0) {
    close(gc_pid_pipe[0]);
    close(sync_pipe[1]);

    pid_t gc_pid = do_fork();
    if (gc_pid < 0)
      _exit(10);

    if (gc_pid == 0) {
      close(gc_pid_pipe[1]);
      char ch = 0;
      if (read_all(sync_pipe[0], &ch, 1) != 0)
        _exit(11);
      close(sync_pipe[0]);

      if (getppid() != parent_pid)
        _exit(12);

      int gc_flag = -1;
      if (prctl(PR_GET_CHILD_SUBREAPER, &gc_flag, 0L, 0L, 0L) != 0)
        _exit(13);
      if (gc_flag != 0)
        _exit(14);

      _exit(42);
    }

    close(sync_pipe[0]);
    if (write_all(gc_pid_pipe[1], &gc_pid, sizeof(gc_pid)) != 0)
      _exit(15);
    close(gc_pid_pipe[1]);
    _exit(21);
  }

  close(gc_pid_pipe[1]);
  close(sync_pipe[0]);

  pid_t gc_pid = -1;
  if (read_all(gc_pid_pipe[0], &gc_pid, sizeof(gc_pid)) != 0) {
    fprintf(stderr, "failed reading gc_pid\n");
    return -1;
  }
  close(gc_pid_pipe[0]);

  int st = 0;
  if (waitpid(mid_pid, &st, 0) != mid_pid) {
    perror("waitpid mid");
    return -1;
  }
  if (!WIFEXITED(st) || WEXITSTATUS(st) != 21) {
    fprintf(stderr, "unexpected mid status: 0x%x\n", st);
    return -1;
  }

  char go = 'g';
  if (write_all(sync_pipe[1], &go, 1) != 0) {
    perror("write sync");
    return -1;
  }
  close(sync_pipe[1]);

  st = 0;
  if (waitpid(gc_pid, &st, 0) != gc_pid) {
    perror("waitpid gc");
    return -1;
  }
  if (!WIFEXITED(st) || WEXITSTATUS(st) != 42) {
    fprintf(stderr, "unexpected gc status: 0x%x\n", st);
    return -1;
  }

  if (prctl(PR_SET_CHILD_SUBREAPER, 0L, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_SET_CHILD_SUBREAPER 0)");
    return -1;
  }
  flag = -1;
  if (prctl(PR_GET_CHILD_SUBREAPER, &flag, 0L, 0L, 0L) != 0) {
    perror("prctl(PR_GET_CHILD_SUBREAPER 0)");
    return -1;
  }
  if (flag != 0) {
    fprintf(stderr, "expected cleared subreaper=0, got %d\n", flag);
    return -1;
  }

  return 0;
}

int main(void) {
  if (check_prctl_name() != 0)
    return 1;
  if (check_subreaper() != 0)
    return 1;
  printf("prctl-name-subreaper-runtime: ok\n");
  return 0;
}
