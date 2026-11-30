/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
    if (!cond) {
        fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
        exit(1);
    }
}

int main(void) {
    struct rlimit orig;
    check_cond(getrlimit(RLIMIT_NOFILE, &orig) == 0, "getrlimit orig");
    check_cond(orig.rlim_cur >= 8 && orig.rlim_max >= orig.rlim_cur, "valid orig rlimit");

    int base_fd = open("/dev/null", O_RDONLY);
    check_cond(base_fd >= 0, "open /dev/null");

    rlim_t low_limit = (rlim_t)(base_fd + 3);
    if (low_limit > orig.rlim_cur) {
        low_limit = orig.rlim_cur;
    }

    struct rlimit low = orig;
    low.rlim_cur = low_limit;
    check_cond(setrlimit(RLIMIT_NOFILE, &low) == 0, "setrlimit lower soft limit");

    struct rlimit cur;
    check_cond(getrlimit(RLIMIT_NOFILE, &cur) == 0, "getrlimit lowered");
    check_cond(cur.rlim_cur == low_limit, "soft limit updated");

    int fds[16];
    int n = 0;
    for (int i = 0; i < 16; i++) {
        int d = dup(base_fd);
        if (d < 0) {
            check_cond(errno == EMFILE, "dup hit EMFILE at soft limit");
            break;
        }
        fds[n++] = d;
    }
    check_cond(n < 16, "filled up to lowered soft limit");

    errno = 0;
    check_cond(dup(base_fd) == -1 && errno == EMFILE, "dup past soft limit returns EMFILE");

    errno = 0;
    check_cond(open("/dev/null", O_RDONLY) == -1 && errno == EMFILE,
               "open past soft limit returns EMFILE");

    errno = 0;
    check_cond(dup2(base_fd, (int)low_limit) == -1 && (errno == EBADF || errno == EMFILE),
               "dup2 at soft limit fails with EBADF/EMFILE");

    for (int i = 0; i < n; i++) {
        close(fds[i]);
    }

    check_cond(setrlimit(RLIMIT_NOFILE, &orig) == 0, "setrlimit restore soft limit");
    check_cond(getrlimit(RLIMIT_NOFILE, &cur) == 0, "getrlimit restored");
    check_cond(cur.rlim_cur == orig.rlim_cur, "soft limit restored");

    int after_fd = dup(base_fd);
    check_cond(after_fd >= 0, "dup succeeds after restoring soft limit");
    close(after_fd);
    close(base_fd);

    printf("RLIMIT_NOFILE_ALL_OK\n");
    return 0;
}
