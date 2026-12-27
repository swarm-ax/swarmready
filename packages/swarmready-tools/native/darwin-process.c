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
enum observation { READ_FAILED, SCOPED_SAMPLE, EXCLUDED_PATHS, ACTIVE, CAPPED, TIMED_OUT, CHANGED };
struct evidence {
  unsigned same_uid, other_uid, denied_identity, exited, denied_path, cwd, vnode;
  enum observation status;
};

struct identity {
  bool hidden;
  uint32_t uid, real, saved;
  uint64_t seconds, micros;
};

struct scratch {
  struct identity identities[PID_LIMIT];
  // Reuse one bounded path buffer per slot across processes.
  char paths[FD_LIMIT][sizeof(((struct vnode_info_path *)0)->vip_path)];
  bool canary;
  int checkout_fd, admin_fd;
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

static enum observation gone(pid_t pid, struct evidence *e) {
  if (pid == getpid()) return READ_FAILED;
  e->exited++;
  return CHANGED;
}

static enum observation descriptors(pid_t pid, struct proc_fdinfo *list, int *count,
                                    struct evidence *e) {
  errno = 0;
  int n = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, list, (FD_LIMIT + 2) * sizeof *list);
  if (n <= 0 && errno == ESRCH) return gone(pid, e);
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

static enum observation identity(pid_t pid, struct identity *id, struct evidence *e) {
  struct proc_bsdinfo b = {0};
  errno = 0;
  int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, sizeof b);
  if (n <= 0 && errno == ESRCH) return gone(pid, e);
  if (n <= 0 && denied(errno) && pid != getpid()) {
    id->hidden = true;
    return SCOPED_SAMPLE;
  }
  if (n != sizeof b || b.pbi_pid != (uint32_t)pid) return READ_FAILED;
  *id = (struct identity){false, b.pbi_uid, b.pbi_ruid, b.pbi_svuid,
                          b.pbi_start_tvsec, b.pbi_start_tvusec};
  return SCOPED_SAMPLE;
}

static enum observation recheck(pid_t pid, const struct identity *before, struct evidence *e) {
  struct identity after = {0};
  enum observation result = identity(pid, &after, e);
  if (result != SCOPED_SAMPLE) return result;
  if (before->hidden) return after.hidden ? SCOPED_SAMPLE : CHANGED;
  if (after.hidden) return READ_FAILED;
  if (before->uid != after.uid || before->real != after.real || before->saved != after.saved ||
      before->seconds != after.seconds || before->micros != after.micros) return CHANGED;
  return SCOPED_SAMPLE;
}

static enum observation check_list(pid_t pid, struct scratch *s, int count, struct evidence *e) {
  int last;
  enum observation result = descriptors(pid, s->last, &last, e);
  if (result != SCOPED_SAMPLE) return result;
  if (count != last) return CHANGED;
  for (int i = 0; i < count; i++)
    if (s->first[i].proc_fd != s->last[i].proc_fd ||
        s->first[i].proc_fdtype != s->last[i].proc_fdtype) return CHANGED;
  return SCOPED_SAMPLE;
}

static enum observation read_cwd(pid_t pid, struct proc_vnodepathinfo *dirs,
                                 path_match match, void *context, struct evidence *e) {
  errno = 0;
  int n = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, dirs, sizeof *dirs);
  if (n <= 0 && errno == ESRCH) return gone(pid, e);
  if (n != sizeof *dirs) return READ_FAILED;
  return observe_path(&dirs->pvi_cdir, true, match, context, e);
}

static enum observation inspect(pid_t pid, struct scratch *s, struct evidence *e,
                                uint64_t deadline, path_match match, void *context) {
  struct proc_vnodepathinfo dirs[2] = {0};
  if (expired(deadline)) return TIMED_OUT;
  enum observation result = read_cwd(pid, &dirs[0], match, context, e);
  if (result != SCOPED_SAMPLE) return result;
  int count = 0;
  // Bracket both FD passes with cwd reads. A change and reversal between
  // reads, or replacement at the same path, can escape this non-atomic sample.
  for (int pass = 0; pass < 2; pass++) {
    if (expired(deadline)) return TIMED_OUT;
    result = pass ? check_list(pid, s, count, e) : descriptors(pid, s->first, &count, e);
    if (result != SCOPED_SAMPLE) return result;
    if ((unsigned)count > s->remaining) return CAPPED;
    s->remaining -= count;
    for (int i = 0; i < count; i++) {
      if (expired(deadline)) return TIMED_OUT;
      if (s->first[i].proc_fdtype != PROX_FDTYPE_VNODE) continue;
      // Only the two descriptors opened by this single-threaded observer
      // for its bracketed mount samples are self-induced activity.
      if (pid == getpid() && s->checkout_fd >= 3 &&
          (s->first[i].proc_fd == s->checkout_fd || s->first[i].proc_fd == s->admin_fd))
        continue;
      struct vnode_fdinfowithpath fd = {0};
      errno = 0;
      int n = proc_pidfdinfo(pid, s->first[i].proc_fd, PROC_PIDFDVNODEPATHINFO, &fd, sizeof fd);
      if (n <= 0 && errno == ESRCH) return gone(pid, e);
      if (n <= 0 && errno == EBADF) {
        if (expired(deadline)) return TIMED_OUT;
        result = check_list(pid, s, count, e);
        return result == SCOPED_SAMPLE ? READ_FAILED : result;
      }
      if (n <= 0 && denied(errno)) {
        if (pid == getpid()) return READ_FAILED;
        if (!pass) { e->denied_path++; s->paths[i][0] = 0; }
        else if (s->paths[i][0]) return CHANGED;
        continue;
      }
      if (n != sizeof fd) return READ_FAILED;
      result = observe_path(&fd.pvip, false, match, context, e);
      if (result != SCOPED_SAMPLE) return result;
      if (!pass) strcpy(s->paths[i], fd.pvip.vip_path);
      else if (strcmp(s->paths[i], fd.pvip.vip_path)) return CHANGED;
      else if (pid == getpid()) s->canary = true;
    }
  }
  if (expired(deadline)) return TIMED_OUT;
  result = read_cwd(pid, &dirs[1], match, context, e);
  if (result != SCOPED_SAMPLE) return result;
  return strcmp(dirs[0].pvi_cdir.vip_path, dirs[1].pvi_cdir.vip_path) ? CHANGED : SCOPED_SAMPLE;
}

static enum observation scan(struct scratch *s, struct evidence *e, uint64_t deadline,
                             path_match match, void *context) {
  if (expired(deadline)) return TIMED_OUT;
  int count, final_count;
  enum observation result = pids(s->initial, &count);
  if (result != SCOPED_SAMPLE) return result;
  for (int i = 0; i < count; i++) {
    if (expired(deadline)) return TIMED_OUT;
    pid_t pid = s->initial[i];
    struct identity *id = &s->identities[i];
    result = identity(pid, id, e);
    if (result != SCOPED_SAMPLE) return result;
    if (id->hidden) { e->denied_identity++; continue; }
    // Effective UID selects scope. Real and saved UIDs guard continuity.
    if (id->uid != getuid()) {
      if (pid == getpid()) return READ_FAILED;
      e->other_uid++;
      continue;
    }
    e->same_uid++;
    result = inspect(pid, s, e, deadline, match, context);
    if (result != SCOPED_SAMPLE) return result;
    if (expired(deadline)) return TIMED_OUT;
    result = recheck(pid, id, e);
    if (result != SCOPED_SAMPLE) return result;
  }
  if (expired(deadline)) return TIMED_OUT;
  result = pids(s->final, &final_count);
  if (result != SCOPED_SAMPLE) return result;
  if (count != final_count || memcmp(s->initial, s->final, count * sizeof(pid_t))) return CHANGED;
  // A stable PID list alone cannot distinguish recycled process numbers.
  for (int i = 0; i < count; i++) {
    if (expired(deadline)) return TIMED_OUT;
    result = recheck(s->final[i], &s->identities[i], e);
    if (result != SCOPED_SAMPLE) return result;
  }
  if (expired(deadline)) return TIMED_OUT;
  if (!e->denied_path) return SCOPED_SAMPLE;
  return s->canary ? EXCLUDED_PATHS : READ_FAILED;
}

// Only SCOPED_SAMPLE and EXCLUDED_PATHS are scoped samples. For the latter,
// report denied_path explicitly under same-uid-visible. A readable self vnode
// must survive both passes. All other statuses require Keep. cwd and vnode
// count successful reads, denied_path counts excluded slots. Neither sample
// proves global absence.
static struct evidence observe_anchored(uint64_t deadline, path_match match, void *context,
                                        int checkout_fd, int admin_fd) {
  struct evidence e = {.status = READ_FAILED};
  if (!match || getuid() != geteuid()) return e;
  struct scratch *s = calloc(1, sizeof *s);
  if (!s) return e;
  s->checkout_fd = checkout_fd;
  s->admin_fd = admin_fd;
  s->remaining = TOTAL_FDS;
  e.status = scan(s, &e, deadline, match, context);
  free(s);
  return e;
}
