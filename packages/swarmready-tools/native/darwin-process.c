// Read-only same-uid-visible observation. Run in a supervised helper. The
// monotonic deadline bounds iteration, but cannot interrupt a blocked syscall.
// Scope excludes denied initial identities, other UIDs, denied vnode paths,
// thread-specific cwd, Mach fileports and mmap-only activity. Count denials
// only at those two boundaries. A later identity denial is a failed check.
// The matcher consumes borrowed paths in place. Never return paths or PIDs.
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#endif

enum { PID_LIMIT = 16384, FD_LIMIT = 16384, TOTAL_FDS = 262144 };
enum observation { READ_FAILED, SCOPED_SAMPLE, ACTIVE, CAPPED, TIMED_OUT, CHANGED };
struct evidence {
  unsigned same_uid, other_uid, denied_identity, exited, denied_path, cwd, vnode;
  enum observation status;
};

struct scratch {
  pid_t initial[PID_LIMIT + 2], final[PID_LIMIT + 2];
  struct proc_fdinfo first[FD_LIMIT + 2], last[FD_LIMIT + 2];
  unsigned remaining;
};

typedef bool (*path_match)(const char *path, bool cwd, void *context);

static bool expired(uint64_t deadline) {
  struct timespec now;
  return clock_gettime(CLOCK_MONOTONIC, &now) != 0 ||
         (uint64_t)now.tv_sec * 1000000000 + now.tv_nsec >= deadline;
}

static bool denied(int error) { return error == EPERM || error == EACCES; }

// Reserve two spare records. Reject even a one-record gap at the end of
// the buffer, since a list API may stop before filling the last slot.
static enum observation list_size(int bytes, int width, int limit, int *count) {
  if (bytes <= 0 || bytes % width) return READ_FAILED;
  if (bytes / width > limit) return CAPPED;
  *count = bytes / width;
  return SCOPED_SAMPLE;
}

static int compare_pid(const void *a, const void *b) {
  pid_t x = *(const pid_t *)a, y = *(const pid_t *)b;
  return (x > y) - (x < y);
}

static enum observation pids(pid_t *list, int *count) {
  int n = proc_listpids(PROC_ALL_PIDS, 0, list, (PID_LIMIT + 2) * sizeof *list);
  enum observation result = list_size(n, sizeof *list, PID_LIMIT, count);
  if (result != SCOPED_SAMPLE) return result;
  qsort(list, *count, sizeof *list, compare_pid);
  bool self = false;
  pid_t observer = getpid();
  for (int i = 0; i < *count; i++) {
    if (list[i] < 0 || (i && list[i] == list[i - 1])) return READ_FAILED;
    if (list[i] == observer) self = true;
  }
  return self ? SCOPED_SAMPLE : READ_FAILED;
}

static enum observation descriptors(pid_t pid, struct proc_fdinfo *list, int *count,
                                    struct evidence *e) {
  errno = 0;
  int n = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, list, (FD_LIMIT + 2) * sizeof *list);
  if (n <= 0 && errno == ESRCH) { e->exited++; return CHANGED; }
  // Zero is ambiguous with a failed read. Never infer an empty list.
  enum observation result = list_size(n, sizeof *list, FD_LIMIT, count);
  if (result != SCOPED_SAMPLE) return result;
  for (int i = 0; i < *count; i++)
    if (list[i].proc_fd < 0 || (i && list[i].proc_fd <= list[i - 1].proc_fd))
      return READ_FAILED;
  return SCOPED_SAMPLE;
}

static enum observation observe_path(const struct vnode_info_path *v, bool cwd,
                                     path_match match, void *context, struct evidence *e) {
  const char *path = v->vip_path;
  if (path[0] != '/' || !memchr(path, 0, sizeof v->vip_path - 1)) return READ_FAILED;
  if (cwd) e->cwd++;
  else e->vnode++;
  return match(path, cwd, context) ? ACTIVE : SCOPED_SAMPLE;
}

static enum observation inspect(pid_t pid, struct scratch *s, struct evidence *e,
                                uint64_t deadline, path_match match, void *context) {
  struct proc_bsdinfo before = {0}, after = {0};
  errno = 0;
  int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &before, sizeof before);
  if (n <= 0 && denied(errno)) {
    e->denied_identity++;
    return pid == getpid() ? READ_FAILED : SCOPED_SAMPLE;
  }
  if (n <= 0 && errno == ESRCH) { e->exited++; return CHANGED; }
  if (n != sizeof before || before.pbi_pid != (uint32_t)pid) return READ_FAILED;
  if (before.pbi_uid != getuid()) {
    e->other_uid++;
    return pid == getpid() ? READ_FAILED : SCOPED_SAMPLE;
  }
  e->same_uid++;

  if (expired(deadline)) return TIMED_OUT;
  struct proc_vnodepathinfo dirs = {0};
  errno = 0;
  n = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &dirs, sizeof dirs);
  if (n <= 0 && errno == ESRCH) { e->exited++; return CHANGED; }
  if (n != sizeof dirs) return READ_FAILED;
  enum observation result = observe_path(&dirs.pvi_cdir, true, match, context, e);
  if (result != SCOPED_SAMPLE) return result;

  if (expired(deadline)) return TIMED_OUT;
  int count, final_count;
  result = descriptors(pid, s->first, &count, e);
  if (result != SCOPED_SAMPLE) return result;
  if ((unsigned)count > s->remaining) return CAPPED;
  s->remaining -= count;
  for (int i = 0; i < count; i++) {
    if (expired(deadline)) return TIMED_OUT;
    if (s->first[i].proc_fdtype != PROX_FDTYPE_VNODE) continue;
    struct vnode_fdinfowithpath fd = {0};
    errno = 0;
    n = proc_pidfdinfo(pid, s->first[i].proc_fd, PROC_PIDFDVNODEPATHINFO, &fd, sizeof fd);
    if (n <= 0 && denied(errno)) { e->denied_path++; continue; }
    if (n <= 0 && errno == ESRCH) { e->exited++; return CHANGED; }
    if (n != sizeof fd) return READ_FAILED;
    result = observe_path(&fd.pvip, false, match, context, e);
    if (result != SCOPED_SAMPLE) return result;
  }

  if (expired(deadline)) return TIMED_OUT;
  result = descriptors(pid, s->last, &final_count, e);
  if (result != SCOPED_SAMPLE) return result;
  if (count != final_count) return CHANGED;
  for (int i = 0; i < count; i++)
    if (s->first[i].proc_fd != s->last[i].proc_fd ||
        s->first[i].proc_fdtype != s->last[i].proc_fdtype) return CHANGED;

  if (expired(deadline)) return TIMED_OUT;
  errno = 0;
  n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &after, sizeof after);
  if (n <= 0 && errno == ESRCH) { e->exited++; return CHANGED; }
  if (n != sizeof after) return READ_FAILED;
  if (before.pbi_pid != after.pbi_pid || before.pbi_uid != after.pbi_uid ||
      before.pbi_start_tvsec != after.pbi_start_tvsec ||
      before.pbi_start_tvusec != after.pbi_start_tvusec) return CHANGED;
  return SCOPED_SAMPLE;
}

static enum observation scan(struct scratch *s, struct evidence *e, uint64_t deadline,
                             path_match match, void *context) {
  if (expired(deadline)) return TIMED_OUT;
  int count, final_count;
  enum observation result = pids(s->initial, &count);
  if (result != SCOPED_SAMPLE) return result;
  for (int i = 0; i < count; i++) {
    if (expired(deadline)) return TIMED_OUT;
    result = inspect(s->initial[i], s, e, deadline, match, context);
    if (result != SCOPED_SAMPLE) return result;
  }
  if (expired(deadline)) return TIMED_OUT;
  result = pids(s->final, &final_count);
  if (result != SCOPED_SAMPLE) return result;
  if (count != final_count || memcmp(s->initial, s->final, count * sizeof(pid_t))) return CHANGED;
  return expired(deadline) ? TIMED_OUT : SCOPED_SAMPLE;
}

// This collector still needs supervised launch and a matcher for checkout,
// admin and verified APFS firmlink views. Keep the platform gate closed
// through mount revalidation, admission, witness, seal and packaged tests.
// Every status except SCOPED_SAMPLE requires Keep. Even SCOPED_SAMPLE
// covers only visible cwd and readable vnode FDs, never global absence.
struct evidence observe_darwin(uint64_t deadline, path_match match, void *context) {
  struct evidence e = {.status = READ_FAILED};
  if (!match || getuid() != geteuid()) return e;
  struct scratch *s = calloc(1, sizeof *s);
  if (!s) return e;
  s->remaining = TOTAL_FDS;
  e.status = scan(s, &e, deadline, match, context);
  free(s);
  return e;
}
