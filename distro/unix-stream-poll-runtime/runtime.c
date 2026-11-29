#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "unix-stream-poll-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static short poll_fd(int fd, short events, int timeout_ms, const char *what) {
  struct pollfd pfd = {.fd = fd, .events = events, .revents = 0};
  for (;;) {
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc < 0 && errno == EINTR) {
      continue;
    }
    require(rc == 1, what);
    return pfd.revents;
  }
}

static void write_all(int fd, const void *buf, size_t len, const char *what) {
  const char *p = (const char *)buf;
  size_t off = 0;
  while (off < len) {
    poll_fd(fd, POLLOUT, 2000, what);
    ssize_t n = write(fd, p + off, len - off);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static void read_exact(int fd, void *buf, size_t len, const char *what) {
  char *p = (char *)buf;
  size_t off = 0;
  while (off < len) {
    poll_fd(fd, POLLIN, 2000, what);
    ssize_t n = read(fd, p + off, len - off);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static void *client_thread(void *arg) {
  const char *sock_path = (const char *)arg;
  int cli = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  require(cli >= 0, "client socket");

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  require(strlen(sock_path) < sizeof(addr.sun_path), "client path len");
  strcpy(addr.sun_path, sock_path);

  int rc = connect(cli, (struct sockaddr *)&addr, sizeof(addr));
  if (rc < 0) {
    require(errno == EINPROGRESS, "client connect");
    short rev = poll_fd(cli, POLLOUT, 2000, "client connect poll");
    require((rev & (POLLERR | POLLHUP)) == 0, "client connect poll clean");
  }

  const char ping[] = "UNIX_PING";
  write_all(cli, ping, sizeof(ping) - 1, "client write UNIX_PING");

  char pong[16];
  memset(pong, 0, sizeof(pong));
  read_exact(cli, pong, 9, "client read UNIX_PONG");
  require(memcmp(pong, "UNIX_PONG", 9) == 0, "client pong matches");

  require(close(cli) == 0, "client close");
  return NULL;
}

int main(void) {
  char sock_path[96];
  snprintf(sock_path, sizeof(sock_path), "/tmp/unix-stream-poll-%ld.sock",
           (long)getpid());
  unlink(sock_path);

  int srv = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  require(srv >= 0, "server socket");
  require((fcntl(srv, F_GETFD) & FD_CLOEXEC) != 0, "server cloexec");

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  require(strlen(sock_path) < sizeof(addr.sun_path), "server path len");
  strcpy(addr.sun_path, sock_path);

  require(bind(srv, (struct sockaddr *)&addr, sizeof(addr)) == 0, "bind");
  require(listen(srv, 4) == 0, "listen");

  pthread_t th;
  require(pthread_create(&th, NULL, client_thread, sock_path) == 0,
          "pthread_create client");

  short srv_rev = poll_fd(srv, POLLIN, 2000, "server accept poll");
  require((srv_rev & POLLIN) != 0, "server POLLIN");

  int acc = accept4(srv, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
  require(acc >= 0, "accept4");
  require((fcntl(acc, F_GETFD) & FD_CLOEXEC) != 0, "acc cloexec");

  char ping[16];
  memset(ping, 0, sizeof(ping));
  read_exact(acc, ping, 9, "server read UNIX_PING");
  require(memcmp(ping, "UNIX_PING", 9) == 0, "server ping matches");

  const char pong[] = "UNIX_PONG";
  write_all(acc, pong, sizeof(pong) - 1, "server write UNIX_PONG");

  short eof_rev = poll_fd(acc, POLLIN, 2000, "server eof poll");
  require((eof_rev & (POLLIN | POLLHUP)) != 0, "server sees peer close");
  char dummy = 0;
  ssize_t eof_r = read(acc, &dummy, 1);
  require(eof_r == 0 || (eof_r == -1 && errno == ECONNRESET),
          "server read EOF after client close");

  require(pthread_join(th, NULL) == 0, "pthread_join client");
  require(close(acc) == 0 && close(srv) == 0, "close acc and srv");
  require(unlink(sock_path) == 0, "unlink sock_path");

  printf("UNIX_STREAM_POLL_ALL_OK\n");
  return 0;
}
