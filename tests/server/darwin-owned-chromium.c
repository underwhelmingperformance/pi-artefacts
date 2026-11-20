#include <assert.h>
#include <stdalign.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK_TYPE(fn, type) static_assert(__builtin_types_compatible_p(__typeof__(&(fn)), type), #fn)
CHECK_TYPE(posix_spawn, int (*)(pid_t *, const char *, const posix_spawn_file_actions_t *, const posix_spawnattr_t *, char *const *, char *const *));
CHECK_TYPE(posix_spawnattr_init, int (*)(posix_spawnattr_t *));
CHECK_TYPE(posix_spawnattr_destroy, int (*)(posix_spawnattr_t *));
CHECK_TYPE(posix_spawnattr_setflags, int (*)(posix_spawnattr_t *, short));
CHECK_TYPE(posix_spawn_file_actions_init, int (*)(posix_spawn_file_actions_t *));
CHECK_TYPE(posix_spawn_file_actions_destroy, int (*)(posix_spawn_file_actions_t *));
CHECK_TYPE(posix_spawn_file_actions_adddup2, int (*)(posix_spawn_file_actions_t *, int, int));
CHECK_TYPE(posix_spawn_file_actions_addopen, int (*)(posix_spawn_file_actions_t *, int, const char *, int, mode_t));
CHECK_TYPE(waitid, int (*)(idtype_t, id_t, siginfo_t *, int));
CHECK_TYPE(waitpid, pid_t (*)(pid_t, int *, int));
CHECK_TYPE(fcntl, int (*)(int, int, ...));
CHECK_TYPE(kill, int (*)(pid_t, int));
CHECK_TYPE(pipe, int (*)(int *));
CHECK_TYPE(close, int (*)(int));
CHECK_TYPE(sigaction, int (*)(int, const struct sigaction *, struct sigaction *));
static_assert(sizeof(struct sigaction) == 16 && offsetof(struct sigaction, sa_handler) == 0 && offsetof(struct sigaction, sa_mask) == 8 && offsetof(struct sigaction, sa_flags) == 12 && SA_NOCLDWAIT == 32, "read-only SIGCHLD disposition");
static_assert(sizeof(posix_spawnattr_t) == 8 && sizeof(posix_spawn_file_actions_t) == 8, "opaque pointer cells");
static_assert(sizeof(pid_t) == 4 && sizeof(id_t) == 4 && sizeof(mode_t) == 2, "scalar sizes");
static_assert(sizeof(siginfo_t) == 104 && alignof(siginfo_t) == 8, "siginfo layout");
static_assert(offsetof(siginfo_t, si_signo) == 0 && offsetof(siginfo_t, si_errno) == 4 && offsetof(siginfo_t, si_code) == 8 && offsetof(siginfo_t, si_pid) == 12 && offsetof(siginfo_t, si_status) == 20, "siginfo fields");
static_assert(POSIX_SPAWN_SETSID == 0x0400 && POSIX_SPAWN_CLOEXEC_DEFAULT == 0x4000, "spawn flags");
static_assert(P_PID == 1 && WEXITED == 4 && WNOWAIT == 32 && WNOHANG == 1, "wait flags");
static_assert(SIGCHLD == 20 && SIGKILL == 9 && CLD_EXITED == 1 && CLD_KILLED == 2 && CLD_DUMPED == 3, "exit record");
static_assert(F_DUPFD_CLOEXEC == 67 && F_SETNOSIGPIPE == 73 && O_RDWR == 2, "FD constants");

int main(int argc, char **argv) {
	if (argc != 2 || strcmp(argv[1], "leader") != 0) return 90;
	if (getpid() != getpgrp() || getpid() != getsid(0)) return 91;
	for (int fd = 5; fd < getdtablesize(); fd++) {
		if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) return 92;
	}
	char command;
	if (read(3, &command, 1) != 1 || command != 'X') return 93;
	int barrier[2];
	if (pipe(barrier) != 0) return 94;
	pid_t leader = getpid();
	pid_t descendant = fork();
	if (descendant < 0) return 95;
	if (descendant == 0) {
		close(barrier[0]);
		dprintf(4, "{\"leader\":%d,\"descendant\":%d,\"group\":%d,\"session\":%d,\"extraFds\":0}\n", leader, getpid(), getpgrp(), getsid(0));
		if (write(barrier[1], "R", 1) != 1) _exit(96);
		close(barrier[1]);
		while (read(3, &command, 1) > 0) { }
		_exit(0);
	}
	close(barrier[1]);
	if (read(barrier[0], &command, 1) != 1) return 97;
	close(barrier[0]);
	return 37;
}
