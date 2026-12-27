#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Replay mountinfo for the GNU probe without requiring a mount namespace.
FILE *fopen(const char *path, const char *mode) {
  FILE *(*open_file)(const char *, const char *) = dlsym(RTLD_NEXT, "fopen");
  if (!open_file) {
    errno = ENOSYS;
    return NULL;
  }
  if (!strcmp(path, "/proc/self/mountinfo")) {
    const char *fixture = getenv("SWARMREADY_TEST_MOUNTINFO");
    if (fixture) path = fixture;
  }
  return open_file(path, mode);
}
