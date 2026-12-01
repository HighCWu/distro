/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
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

static void check_zeros(int fd, off_t off, size_t len, const char *msg) {
    uint8_t buf[64];
    check_cond(len <= sizeof(buf), "check_zeros len");
    ssize_t n = pread(fd, buf, len, off);
    check_cond(n == (ssize_t)len, msg);
    for (size_t i = 0; i < len; i++) {
        check_cond(buf[i] == 0, msg);
    }
}

int main(void) {
    char path[] = "/tmp/trunc_ftrunc_XXXXXX";
    int fd = mkstemp(path);
    check_cond(fd >= 0, "mkstemp");

    const char *msg = "HELLO_TRUNCATE";
    size_t msg_len = strlen(msg);
    check_cond(pwrite(fd, msg, msg_len, 0) == (ssize_t)msg_len, "pwrite initial");

    struct stat st;
    check_cond(fstat(fd, &st) == 0 && st.st_size == (off_t)msg_len, "initial st_size");

    check_cond(ftruncate(fd, 8192) == 0, "ftruncate extend 8192");
    check_cond(fstat(fd, &st) == 0 && st.st_size == 8192, "extended st_size == 8192");
    check_zeros(fd, 4096, 64, "sparse hole zeros at 4096");

    check_cond(ftruncate(fd, 5) == 0, "ftruncate shrink 5");
    check_cond(fstat(fd, &st) == 0 && st.st_size == 5, "shrunk st_size == 5");
    char head[16];
    check_cond(pread(fd, head, 5, 0) == 5 && memcmp(head, "HELLO", 5) == 0, "head HELLO");

    check_cond(ftruncate(fd, 4096) == 0, "ftruncate re-extend 4096");
    check_cond(fstat(fd, &st) == 0 && st.st_size == 4096, "re-extended st_size == 4096");
    check_zeros(fd, 5, 64, "discarded tail zeroed on re-extend");
    close(fd);

    check_cond(truncate(path, 3) == 0, "truncate shrink 3");
    check_cond(stat(path, &st) == 0 && st.st_size == 3, "stat st_size == 3");

    check_cond(truncate(path, 1024) == 0, "truncate extend 1024");
    check_cond(stat(path, &st) == 0 && st.st_size == 1024, "stat st_size == 1024");

    int ro_fd = open(path, O_RDONLY);
    check_cond(ro_fd >= 0, "open O_RDONLY");
    check_cond(pread(ro_fd, head, 3, 0) == 3 && memcmp(head, "HEL", 3) == 0, "head HEL");
    check_zeros(ro_fd, 3, 32, "zeros after HEL");

    errno = 0;
    check_cond(ftruncate(ro_fd, 10) == -1 && (errno == EINVAL || errno == EBADF),
               "ftruncate on O_RDONLY fails");
    close(ro_fd);

    errno = 0;
    check_cond(ftruncate(-1, 10) == -1 && errno == EBADF, "ftruncate -1 returns EBADF");
    errno = 0;
    check_cond(truncate("/nonexistent_trunc_path", 10) == -1 && errno == ENOENT,
               "truncate nonexistent returns ENOENT");
    errno = 0;
    check_cond(truncate("/tmp", 0) == -1 && errno == EISDIR, "truncate /tmp returns EISDIR");

    int rw_fd = open(path, O_RDWR);
    check_cond(rw_fd >= 0, "open O_RDWR for EINVAL");
    errno = 0;
    check_cond(ftruncate(rw_fd, -1) == -1 && errno == EINVAL,
               "ftruncate negative len returns EINVAL");
    close(rw_fd);

    errno = 0;
    check_cond(truncate(path, -1) == -1 && errno == EINVAL,
               "truncate negative len returns EINVAL");

    check_cond(unlink(path) == 0, "unlink");
    printf("TRUNCATE_FTRUNCATE_ALL_OK\n");
    return 0;
}
