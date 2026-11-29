#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "popen-subshell-pipe-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void read_all_fp(FILE *fp, char *buf, size_t cap) {
  size_t off = 0;
  while (off + 1 < cap) {
    size_t n = fread(buf + off, 1, cap - 1 - off, fp);
    off += n;
    if (n == 0) {
      require(!ferror(fp), "fread popen stdout");
      break;
    }
  }
  buf[off] = '\0';
}

int main(void) {
  FILE *fp = popen("printf 'subshell-ok-%d\\n' 42", "r");
  require(fp != NULL, "popen read printf");
  char buf[128];
  read_all_fp(fp, buf, sizeof(buf));
  require(strcmp(buf, "subshell-ok-42\n") == 0, "popen printf output");
  int st = pclose(fp);
  require(st != -1 && WIFEXITED(st) && WEXITSTATUS(st) == 0,
          "pclose printf exit 0");

  fp = popen("echo a; echo b; exit 7", "r");
  require(fp != NULL, "popen read exit 7");
  read_all_fp(fp, buf, sizeof(buf));
  require(strcmp(buf, "a\nb\n") == 0, "popen multi-line output");
  st = pclose(fp);
  require(st != -1 && WIFEXITED(st) && WEXITSTATUS(st) == 7,
          "pclose exit 7");

  fp = popen("read line && test \"$line\" = pipe-in-ok", "w");
  require(fp != NULL, "popen write pass");
  require(fputs("pipe-in-ok\n", fp) != EOF, "fputs pipe-in-ok");
  require(fflush(fp) == 0, "fflush popen write");
  st = pclose(fp);
  require(st != -1 && WIFEXITED(st) && WEXITSTATUS(st) == 0,
          "pclose write exit 0");

  fp = popen("read line && test \"$line\" = nope", "w");
  require(fp != NULL, "popen write fail");
  require(fputs("mismatch\n", fp) != EOF, "fputs mismatch");
  require(fflush(fp) == 0, "fflush popen mismatch");
  st = pclose(fp);
  require(st != -1 && WIFEXITED(st) && WEXITSTATUS(st) == 1,
          "pclose write exit 1");

  printf("POPEN_SUBSHELL_PIPE_ALL_OK\n");
  return 0;
}
