#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Replay limited proc visibility for the GNU probe.
FILE *fopen(const char *path, const char *mode) {
  FILE *(*open_file)(const char *, const char *) = dlsym(RTLD_NEXT, "fopen");
  if (!open_file) {
    errno = ENOSYS;
    return NULL;
  }
  if (!strcmp(path, "/proc/self/mountinfo")) {
    const char *fixture = getenv("SWARMREADY_TEST_MOUNTINFO");
    if (fixture) path = fixture;
  } else if (!strncmp(path, "/proc/", 6)) {
    const char *ready = getenv("SWARMREADY_TEST_HIDE_LEAF_FILE");
    FILE *ids = ready ? open_file(ready, "r") : NULL;
    if (ids) {
      int leader, leaf;
      int count = fscanf(ids, "%d %d", &leader, &leaf);
      fclose(ids);
      if (count == 2 && leaf > 1) {
        char hidden[64];
        snprintf(hidden, sizeof(hidden), "/proc/%d/stat", leaf);
        if (!strcmp(path, hidden)) {
          errno = ENOENT;
          return NULL;
        }
      }
    }
  }
  return open_file(path, mode);
}

// Model a first post-reap probe that cannot certify absence.
int kill(pid_t pid, int signal) {
  int (*signal_process)(pid_t, int) = dlsym(RTLD_NEXT, "kill");
  if (!signal_process) {
    errno = ENOSYS;
    return -1;
  }
  static bool injected;
  const char *first = pid < -1 && !signal && !injected
                          ? getenv("SWARMREADY_TEST_FIRST_ABSENT_PROBE") : NULL;
  int result = signal_process(pid, signal);
  if (!first || result != -1 || errno != ESRCH) return result;
  injected = true;
  if (!strcmp(first, "present")) return 0;
  errno = EPERM;
  return -1;
}
