/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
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

static void die(const char *msg) {
    perror(msg);
    exit(1);
}

static void check_cond(int cond, const char *msg) {
    if (!cond) {
        fprintf(stderr, "assertion failed: %s\n", msg);
        exit(1);
    }
}

static int run_exec_child(int fd_keep, int fd_ce1, int fd_ce2) {
    int flags = fcntl(fd_keep, F_GETFD);
    check_cond(flags == 0, "child fd_keep F_GETFD == 0");

    errno = 0;
    check_cond(fcntl(fd_ce1, F_GETFD) == -1 && errno == EBADF, "child fd_ce1 closed");
    errno = 0;
    check_cond(fcntl(fd_ce2, F_GETFD) == -1 && errno == EBADF, "child fd_ce2 closed");

    const char *ok = "CLOEXEC_EXEC_OK\n";
    size_t len = strlen(ok);
    ssize_t wr = write(fd_keep, ok, len);
    check_cond(wr == (ssize_t)len, "child write fd_keep");
    return 0;
}

static void test_emfile_and_minfd(int base_fd) {
    struct rlimit orig;
    if (getrlimit(RLIMIT_NOFILE, &orig) != 0) {
        die("getrlimit");
    }

    int high = fcntl(base_fd, F_DUPFD_CLOEXEC, 32);
    check_cond(high >= 32, "F_DUPFD_CLOEXEC min_fd=32");
    check_cond(fcntl(high, F_GETFD) == FD_CLOEXEC, "high FD_CLOEXEC set");

    struct rlimit tight = orig;
    tight.rlim_cur = (rlim_t)(high + 1);
    if (setrlimit(RLIMIT_NOFILE, &tight) != 0) {
        die("setrlimit tight");
    }

    errno = 0;
    int inv = fcntl(base_fd, F_DUPFD_CLOEXEC, high + 1);
    check_cond(inv == -1 && (errno == EINVAL || errno == EMFILE), "min_fd >= RLIMIT_NOFILE");

    int fillers[64];
    int nfill = 0;
    for (int i = 0; i < 64; i++) {
        int fd = fcntl(base_fd, F_DUPFD_CLOEXEC, 0);
        if (fd < 0) {
            check_cond(errno == EMFILE, "EMFILE when fd table full");
            break;
        }
        fillers[nfill++] = fd;
    }
    errno = 0;
    check_cond(fcntl(base_fd, F_DUPFD_CLOEXEC, 0) == -1 && errno == EMFILE,
               "F_DUPFD_CLOEXEC returns EMFILE at limit");

    for (int i = 0; i < nfill; i++) {
        close(fillers[i]);
    }
    if (setrlimit(RLIMIT_NOFILE, &orig) != 0) {
        die("setrlimit restore");
    }
    close(high);
}

int main(int argc, char **argv) {
    if (argc == 5 && strcmp(argv[1], "--exec-check") == 0) {
        return run_exec_child(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]));
    }

    int pfd[2];
    if (pipe(pfd) != 0) {
        die("pipe");
    }

    check_cond(fcntl(pfd[0], F_GETFD) == 0, "initial pipe read fd F_GETFD == 0");
    check_cond(fcntl(pfd[0], F_SETFD, FD_CLOEXEC) == 0, "F_SETFD FD_CLOEXEC");
    check_cond(fcntl(pfd[0], F_GETFD) == FD_CLOEXEC, "F_GETFD == FD_CLOEXEC");

    int dup_ce = fcntl(pfd[1], F_DUPFD_CLOEXEC, 20);
    check_cond(dup_ce >= 20, "F_DUPFD_CLOEXEC min_fd=20");
    check_cond(fcntl(dup_ce, F_GETFD) == FD_CLOEXEC, "dup_ce has FD_CLOEXEC");

    int dup_keep = fcntl(pfd[1], F_DUPFD, 20);
    check_cond(dup_keep >= 20 && dup_keep != dup_ce, "F_DUPFD min_fd=20");
    check_cond(fcntl(dup_keep, F_GETFD) == 0, "dup_keep has no FD_CLOEXEC");

    check_cond(fcntl(pfd[1], F_SETFD, FD_CLOEXEC) == 0, "set FD_CLOEXEC on pfd[1]");

    test_emfile_and_minfd(pfd[1]);

    pid_t pid = do_fork();
    if (pid < 0) {
        die("fork");
    }
    if (pid == 0) {
        char s_keep[16], s_ce1[16], s_ce2[16];
        snprintf(s_keep, sizeof(s_keep), "%d", dup_keep);
        snprintf(s_ce1, sizeof(s_ce1), "%d", pfd[1]);
        snprintf(s_ce2, sizeof(s_ce2), "%d", dup_ce);
        char *child_argv[] = {"/proc/self/exe", "--exec-check", s_keep, s_ce1, s_ce2, NULL};
        execv("/proc/self/exe", child_argv);
        _exit(127);
    }

    close(dup_keep);
    close(dup_ce);
    close(pfd[1]);

    char buf[64];
    ssize_t nread = read(pfd[0], buf, sizeof(buf) - 1);
    check_cond(nread > 0, "parent read from pipe");
    buf[nread] = '\0';
    check_cond(strcmp(buf, "CLOEXEC_EXEC_OK\n") == 0, "child output match");
    close(pfd[0]);

    int status = 0;
    check_cond(waitpid(pid, &status, 0) == pid, "waitpid");
    check_cond(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exited 0");

    printf("FCNTL_DUPFD_CLOEXEC_ALL_OK\n");
    return 0;
}
