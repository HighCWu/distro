#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int check_fd_flags(int fd, const char *label) {
  int fd_fl = fcntl(fd, F_GETFD);
  if (fd_fl < 0) {
    perror(label);
    return -1;
  }
  if ((fd_fl & FD_CLOEXEC) == 0) {
    fprintf(stderr, "%s: expected FD_CLOEXEC, got 0x%x\n", label, fd_fl);
    return -1;
  }
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0) {
    perror(label);
    return -1;
  }
  if ((fl & O_NONBLOCK) == 0) {
    fprintf(stderr, "%s: expected O_NONBLOCK, got 0x%x\n", label, fl);
    return -1;
  }
  return 0;
}

int main(void) {
  if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) {
    perror("signal(SIGPIPE, SIG_IGN)");
    return 1;
  }

  int pfd[2];
  if (pipe2(pfd, O_NONBLOCK | O_CLOEXEC) != 0) {
    perror("pipe2");
    return 1;
  }

  if (check_fd_flags(pfd[0], "pfd[0]") != 0 ||
      check_fd_flags(pfd[1], "pfd[1]") != 0) {
    return 1;
  }

  char buf[4096];
  errno = 0;
  ssize_t r = read(pfd[0], buf, sizeof(buf));
  if (r != -1 || errno != EAGAIN) {
    fprintf(stderr, "empty read: ret=%zd errno=%d\n", r, errno);
    return 1;
  }

  memset(buf, 'A', sizeof(buf));
  size_t written = 0;
  int hit_eagain = 0;
  for (int i = 0; i < 4096; i++) {
    errno = 0;
    ssize_t w = write(pfd[1], buf, sizeof(buf));
    if (w > 0) {
      written += (size_t)w;
      continue;
    }
    if (w == -1 && errno == EAGAIN) {
      hit_eagain = 1;
      break;
    }
    if (w == -1 && errno == EINTR)
      continue;
    perror("fill write");
    return 1;
  }
  if (!hit_eagain || written == 0) {
    fprintf(stderr, "full pipe did not hit EAGAIN (written=%zu)\n", written);
    return 1;
  }

  size_t drained = 0;
  for (;;) {
    errno = 0;
    r = read(pfd[0], buf, sizeof(buf));
    if (r > 0) {
      drained += (size_t)r;
      continue;
    }
    if (r == -1 && errno == EAGAIN)
      break;
    if (r == -1 && errno == EINTR)
      continue;
    perror("drain read");
    return 1;
  }
  if (drained != written) {
    fprintf(stderr, "drained=%zu != written=%zu\n", drained, written);
    return 1;
  }

  int wr_fl = fcntl(pfd[1], F_GETFL);
  if (wr_fl < 0) {
    perror("fcntl F_GETFL");
    return 1;
  }
  if (fcntl(pfd[1], F_SETFL, wr_fl & ~O_NONBLOCK) != 0) {
    perror("fcntl F_SETFL clear O_NONBLOCK");
    return 1;
  }
  int cleared_fl = fcntl(pfd[1], F_GETFL);
  if (cleared_fl < 0 || (cleared_fl & O_NONBLOCK) != 0) {
    fprintf(stderr, "O_NONBLOCK not cleared: 0x%x\n", cleared_fl);
    return 1;
  }

  if (write(pfd[1], "hello", 5) != 5) {
    perror("write hello");
    return 1;
  }
  if (read(pfd[0], buf, 5) != 5 || memcmp(buf, "hello", 5) != 0) {
    fprintf(stderr, "read hello mismatch\n");
    return 1;
  }

  if (fcntl(pfd[1], F_SETFL, cleared_fl | O_NONBLOCK) != 0) {
    perror("fcntl F_SETFL set O_NONBLOCK");
    return 1;
  }
  int restored_fl = fcntl(pfd[1], F_GETFL);
  if (restored_fl < 0 || (restored_fl & O_NONBLOCK) == 0) {
    fprintf(stderr, "O_NONBLOCK not restored: 0x%x\n", restored_fl);
    return 1;
  }

  close(pfd[0]);
  errno = 0;
  ssize_t w = write(pfd[1], "x", 1);
  if (w != -1 || errno != EPIPE) {
    fprintf(stderr, "closed reader write: ret=%zd errno=%d\n", w, errno);
    return 1;
  }
  close(pfd[1]);

  printf("pipe2-nonblock-eagain-runtime: ok\n");
  return 0;
}
