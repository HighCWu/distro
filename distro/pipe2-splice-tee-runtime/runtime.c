#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sendfile.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "pipe2-splice-tee-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void read_exact(int fd, char *buf, size_t len, const char *what) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, buf + off, len - off);
    require(n > 0, what);
    off += (size_t)n;
  }
}

int main(void) {
  int p1[2] = {-1, -1};
  int p2[2] = {-1, -1};
  require(pipe2(p1, O_NONBLOCK | O_CLOEXEC) == 0, "pipe2 p1");
  require(pipe2(p2, O_NONBLOCK | O_CLOEXEC) == 0, "pipe2 p2");

  require((fcntl(p1[0], F_GETFD) & FD_CLOEXEC) != 0, "p1[0] cloexec");
  require((fcntl(p1[1], F_GETFD) & FD_CLOEXEC) != 0, "p1[1] cloexec");
  require((fcntl(p1[0], F_GETFL) & O_NONBLOCK) != 0, "p1[0] nonblock");
  require((fcntl(p1[1], F_GETFL) & O_NONBLOCK) != 0, "p1[1] nonblock");

  char tmp_byte = 0;
  require(read(p1[0], &tmp_byte, 1) == -1 && errno == EAGAIN,
          "empty p1[0] EAGAIN");

  const char payload[] = "pipe2-splice-tee-payload-0123456789";
  const size_t len = sizeof(payload) - 1;
  ssize_t wr = write(p1[1], payload, len);
  require(wr == (ssize_t)len, "write payload to p1[1]");

  ssize_t teed = tee(p1[0], p2[1], len, SPLICE_F_NONBLOCK);
  require(teed == (ssize_t)len, "tee p1[0] -> p2[1]");

  char buf[64];
  memset(buf, 0, sizeof(buf));
  read_exact(p2[0], buf, len, "read teed from p2[0]");
  require(memcmp(buf, payload, len) == 0, "teed payload matches");
  require(read(p2[0], &tmp_byte, 1) == -1 && errno == EAGAIN,
          "p2[0] drained EAGAIN");

  char tmpl_a[] = "/tmp/pipe2-splice-a-XXXXXX";
  char tmpl_b[] = "/tmp/pipe2-splice-b-XXXXXX";
  int fd_a = mkstemp(tmpl_a);
  int fd_b = mkstemp(tmpl_b);
  require(fd_a >= 0 && fd_b >= 0, "mkstemp");
  require(unlink(tmpl_a) == 0 && unlink(tmpl_b) == 0, "unlink temp files");

  ssize_t sp = splice(p1[0], NULL, fd_a, NULL, len, SPLICE_F_NONBLOCK);
  require(sp == (ssize_t)len, "splice p1[0] -> fd_a");
  require(read(p1[0], &tmp_byte, 1) == -1 && errno == EAGAIN,
          "p1[0] empty after splice");

  memset(buf, 0, sizeof(buf));
  require(lseek(fd_a, 0, SEEK_SET) == 0, "lseek fd_a");
  read_exact(fd_a, buf, len, "read spliced fd_a");
  require(memcmp(buf, payload, len) == 0, "spliced payload matches");

  off_t in_off = 0;
  ssize_t sf = sendfile(fd_b, fd_a, &in_off, len);
  require(sf == (ssize_t)len, "sendfile fd_a -> fd_b");
  require(in_off == (off_t)len, "sendfile updated offset");

  memset(buf, 0, sizeof(buf));
  require(lseek(fd_b, 0, SEEK_SET) == 0, "lseek fd_b");
  read_exact(fd_b, buf, len, "read sendfile fd_b");
  require(memcmp(buf, payload, len) == 0, "sendfile payload matches");

  require(close(fd_a) == 0 && close(fd_b) == 0, "close temp files");
  require(close(p1[0]) == 0 && close(p1[1]) == 0, "close p1");
  require(close(p2[0]) == 0 && close(p2[1]) == 0, "close p2");

  printf("PIPE2_SPLICE_TEE_ALL_OK\n");
  return 0;
}
