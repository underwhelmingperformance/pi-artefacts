#include <stdio.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include <stddef.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
_Static_assert(sizeof(struct proc_bsdshortinfo) == 64, "Chromium short BSD info size");
_Static_assert(offsetof(struct proc_bsdshortinfo, pbsi_pid) == 0, "Chromium PID offset");
_Static_assert(offsetof(struct proc_bsdshortinfo, pbsi_pgid) == 8, "Chromium group offset");
_Static_assert(offsetof(struct proc_bsdshortinfo, pbsi_status) == 12, "Chromium state offset");
_Static_assert(PROC_PGRP_ONLY == 2, "Chromium group list flavour");
_Static_assert(PROC_PIDT_SHORTBSDINFO == 13, "Chromium observation flavour");
_Static_assert(SZOMB == 5, "Chromium terminal state");

int main(void) {
	int ready[2], finish[2];
	if (pipe(ready) != 0 || pipe(finish) != 0) {
		return 1;
	}
	pid_t child = fork();
	if (child == -1) {
		return 2;
	}
	if (child == 0) {
		close(ready[0]);
		close(finish[1]);
		if (setpgid(0, 0) != 0 || write(ready[1], "r", 1) != 1) {
			_exit(3);
		}
		char command;
		if (read(finish[0], &command, 1) != 1) {
			_exit(4);
		}
		_exit(0);
	}
	close(ready[1]);
	close(finish[0]);
	char command;
	if (read(ready[0], &command, 1) != 1) {
		return 5;
	}
	printf("%d\n", child);
	fflush(stdout);
	/* The test owns this parent, so no unrelated init controls zombie reaping. */
	getchar();
	if (write(finish[1], "x", 1) != 1) {
		return 6;
	}
	siginfo_t info;
	if (waitid(P_PID, (id_t)child, &info, WEXITED | WNOWAIT) != 0 || info.si_pid != child) {
		return 7;
	}
	puts("terminal");
	fflush(stdout);
	getchar();
	if (waitpid(child, NULL, 0) != child) {
		return 8;
	}
	return 0;
}
