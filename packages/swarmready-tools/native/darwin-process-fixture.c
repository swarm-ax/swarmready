#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#include <libproc.h>
#include <sys/wait.h>
#include <sys/stat.h>
static pid_t child;
#else
// Linux exercises the policy with synthetic records only.
#include <stdint.h>
enum { PROC_ALL_PIDS, PROC_PIDTBSDINFO, PROC_PIDVNODEPATHINFO, PROC_PIDLISTFDS,
       PROC_PIDFDVNODEPATHINFO, PROX_FDTYPE_VNODE };
struct proc_bsdinfo { uint32_t pbi_pid, pbi_uid, pbi_ruid, pbi_svuid, pbi_start_tvsec, pbi_start_tvusec; };
struct proc_fdinfo { int proc_fd; unsigned proc_fdtype; };
struct vnode_info_path { char vip_path[1024]; };
struct proc_vnodepathinfo { struct vnode_info_path pvi_cdir; };
struct vnode_fdinfowithpath { struct vnode_info_path pvip; };
#endif
#include <assert.h>
#include <fcntl.h>
#include <sys/types.h>
#include <unistd.h>

static int fixture_list(unsigned, unsigned, void *, int);
static int fixture_info(pid_t, int, uint64_t, void *, int);
static int fixture_fd(pid_t, int, int, void *, int);
#include <time.h>
static uint64_t deadline;
static int timeout_now;
static int fixture_clock(clockid_t clock, struct timespec *now) {
  if (timeout_now) {
    now->tv_sec = deadline / 1000000000;
    now->tv_nsec = deadline % 1000000000;
    return 0;
  }
  return clock_gettime(clock, now);
}
#define clock_gettime fixture_clock
#define proc_listpids fixture_list
#define proc_pidinfo fixture_info
#define proc_pidfdinfo fixture_fd
#include "darwin-process.c"
static struct evidence observe_darwin(uint64_t end, path_match match, void *context) {
  return observe_anchored(end, match, context, -1, -1);
}
#undef clock_gettime
#undef proc_listpids
#undef proc_pidinfo
#undef proc_pidfdinfo

enum scenario {
  NORMAL, ANCHORS, PEER_ANCHOR, OTHER, DENIED, EXITED, SHORT_ID, REUSED, LOST_ID, BAD_CWD, NO_CWD,
  EMPTY, SHORT_LIST, FD_CAP, FD_CHANGE, FD_DENIED, FD_ERROR, BAD_PATH, FULL_PATH,
  PID_CAP, PID_CHANGE, PID_SHORT, DUPLICATE, PEER_DENIED, NO_CANARY, CLOSED, MOVED, REOPENED,
  REAL_UID, SAVED_UID, EFFECTIVE_UID, RECYCLED, SELF_DENIED, SELF_OTHER, BAD_PID,
  MISSING_SELF, PEER_EXIT, LATE_EXIT, BAD_FDS, MID_TIMEOUT, NATIVE
};
static enum scenario mode;
static unsigned lists, identities, descriptors_read, cwd_reads, fd_reads;

static int fixture_list(unsigned type, unsigned arg, void *buffer, int size) {
  assert(type == PROC_ALL_PIDS && arg == 0);
  pid_t *list = buffer;
#ifdef __APPLE__
  if (mode == NATIVE) {
    int bytes = proc_listpids(type, arg, buffer, size);
    assert(bytes > 0 && bytes < size && bytes % sizeof(pid_t) == 0);
    bool found = false, found_child = false;
    for (int i = 0; i < bytes / (int)sizeof(pid_t); i++)
      if (list[i] == getpid()) found = true;
      else if (list[i] == child) found_child = true;
    assert(found && found_child);
    list[0] = child;
    list[1] = getpid();
    return 2 * sizeof(pid_t);
  }
#endif
  list[0] = mode == MISSING_SELF ? 0 : getpid();
  if (mode == PEER_ANCHOR || mode == OTHER || mode == DENIED || mode == PEER_DENIED || mode == NO_CANARY ||
      mode == PEER_EXIT || mode == LATE_EXIT) {
    list[1] = 0;
    return 2 * sizeof(pid_t);
  }
  lists++;
  if (mode == PID_CAP) return size - (int)sizeof(pid_t);
  if (mode == PID_SHORT) return 1;
  if (mode == DUPLICATE || (mode == PID_CHANGE && lists == 2)) {
    list[1] = mode == DUPLICATE ? getpid() : 0;
    return 2 * sizeof(pid_t);
  }
  return sizeof(pid_t);
}

static int fixture_info(pid_t pid, int flavor, uint64_t arg, void *buffer, int size) {
#ifdef __APPLE__
  if (mode == NATIVE) return proc_pidinfo(pid, flavor, arg, buffer, size);
#endif
  assert((pid == getpid() || pid == 0) && arg == 0);
  if (flavor == PROC_PIDTBSDINFO) {
    struct proc_bsdinfo *b = buffer;
    identities++;
    if (mode == SELF_DENIED || (mode == DENIED && !pid) || (mode == LOST_ID && identities == 2)) { errno = EPERM; return 0; }
    if (mode == EXITED || mode == PEER_EXIT) { errno = ESRCH; return 0; }
    b->pbi_pid = pid + (mode == BAD_PID);
    b->pbi_ruid = mode == REAL_UID && identities == 2;
    b->pbi_svuid = mode == SAVED_UID && identities == 2;
    b->pbi_uid = getuid() + ((mode == OTHER && !pid) || mode == SELF_OTHER ||
                              (mode == EFFECTIVE_UID && identities == 2));
    b->pbi_start_tvusec = (mode == REUSED || (mode == RECYCLED && lists == 2)) ? identities : 1;
    return size - (mode == SHORT_ID);
  }
  if (flavor == PROC_PIDVNODEPATHINFO) {
    struct proc_vnodepathinfo *d = buffer;
    if (mode == NO_CWD) { errno = EACCES; return 0; }
    cwd_reads++;
    if (mode == MID_TIMEOUT) timeout_now = 1;
    if (mode != BAD_CWD) strcpy(d->pvi_cdir.vip_path, mode == MOVED && cwd_reads == 2 ? "/new" : "/cwd");
    return size;
  }
  assert(flavor == PROC_PIDLISTFDS);
  struct proc_fdinfo *f = buffer;
  descriptors_read++;
  if (mode == EMPTY) return 0;
  if (mode == SHORT_LIST) return 1;
  if (mode == FD_CAP) return size;
  f->proc_fd = (mode == FD_CHANGE || mode == CLOSED) ? (int)descriptors_read : 1;
  if (mode == ANCHORS || mode == PEER_ANCHOR) f->proc_fd = 5;
  f->proc_fdtype = mode == NO_CANARY && pid ? 0 : PROX_FDTYPE_VNODE;
  if (mode == BAD_FDS) { f[1] = f[0]; return 2 * sizeof *f; }
  return sizeof *f;
}

static int fixture_fd(pid_t pid, int fd, int flavor, void *buffer, int size) {
#ifdef __APPLE__
  if (mode == NATIVE) return proc_pidfdinfo(pid, fd, flavor, buffer, size);
#endif
  assert((pid == getpid() || !pid) && fd >= 0 && flavor == PROC_PIDFDVNODEPATHINFO);
  fd_reads++;
  if (mode == LATE_EXIT) { errno = ESRCH; return 0; }
  if (mode == FD_DENIED || (!pid && (mode == PEER_DENIED || mode == NO_CANARY))) { errno = EACCES; return 0; }
  if (mode == FD_ERROR || mode == CLOSED) { errno = EBADF; return 0; }
  struct vnode_fdinfowithpath *v = buffer;
  strcpy(v->pvip.vip_path, mode == REOPENED && fd_reads == 2 ? "/new" : "/file");
  if (mode == BAD_PATH || mode == FULL_PATH)
    memset(v->pvip.vip_path + 1, 'a', sizeof v->pvip.vip_path - 1 - (mode == FULL_PATH));
  return size;
}

static bool matches(const char *path, bool cwd, void *context) {
  const char **wanted = context;
  return wanted[cwd] && !strcmp(path, wanted[cwd]);
}

static struct evidence check(enum scenario test, enum observation status,
                             const char *cwd, const char *file) {
  mode = test;
  lists = identities = descriptors_read = cwd_reads = fd_reads = timeout_now = 0;
  const char *wanted[] = {file, cwd};
  struct evidence e = observe_darwin(deadline, matches, wanted);
  assert(e.status == status);
  return e;
}

int main(int argc, char **argv) {
  alarm(5);
  assert(argc == 2 && chdir(argv[1]) == 0);
  check(NORMAL, TIMED_OUT, NULL, NULL);
  assert(!lists);
  struct timespec now;
  assert(clock_gettime(CLOCK_MONOTONIC, &now) == 0);
  deadline = (uint64_t)now.tv_sec * 1000000000 + now.tv_nsec + 2000000000;
  struct evidence e = check(NORMAL, SCOPED_SAMPLE, NULL, NULL);
  assert(e.same_uid == 1 && e.cwd == 2 && e.vnode == 2 && lists == 2);
  check(NORMAL, ACTIVE, "/cwd", NULL);
  check(NORMAL, ACTIVE, NULL, "/file");
  const char *wanted[] = {"/file", NULL};
  mode = ANCHORS;
  assert(observe_anchored(deadline, matches, wanted, 5, 6).status == SCOPED_SAMPLE);
  assert(observe_anchored(deadline, matches, wanted, 3, 4).status == ACTIVE);
  mode = PEER_ANCHOR;
  assert(observe_anchored(deadline, matches, wanted, 5, 6).status == ACTIVE);
  assert(check(OTHER, SCOPED_SAMPLE, NULL, NULL).other_uid == 1 && descriptors_read == 2);
  assert(check(DENIED, SCOPED_SAMPLE, NULL, NULL).denied_identity == 1 && descriptors_read == 2);
  assert(check(EXITED, READ_FAILED, NULL, NULL).exited == 0);
  assert(check(PEER_EXIT, CHANGED, NULL, NULL).exited == 1);
  assert(check(LATE_EXIT, CHANGED, NULL, NULL).exited == 1);
  check(MID_TIMEOUT, TIMED_OUT, NULL, NULL);
  assert(!descriptors_read);
  check(FD_DENIED, READ_FAILED, NULL, NULL);
  check(NO_CANARY, READ_FAILED, NULL, NULL);
  check(MOVED, ACTIVE, "/new", NULL);
  check(REOPENED, ACTIVE, NULL, "/new");
  enum scenario churn[] = {MOVED, REOPENED, CLOSED, REAL_UID, SAVED_UID, EFFECTIVE_UID, RECYCLED};
  for (unsigned i = 0; i < sizeof churn / sizeof *churn; i++)
    check(churn[i], CHANGED, NULL, NULL);
  assert(check(PEER_DENIED, EXCLUDED_PATHS, NULL, NULL).denied_path == 1);
  check(PID_CAP, CAPPED, NULL, NULL);
  check(FD_CAP, CAPPED, NULL, NULL);
  check(PID_CHANGE, CHANGED, NULL, NULL);
  check(FD_CHANGE, CHANGED, NULL, NULL);
  check(REUSED, CHANGED, NULL, NULL);
  enum scenario errors[] = {SHORT_ID, LOST_ID, BAD_CWD, NO_CWD, EMPTY, SHORT_LIST,
                            FD_ERROR, BAD_PATH, FULL_PATH, PID_SHORT, DUPLICATE, SELF_DENIED, SELF_OTHER, BAD_PID, MISSING_SELF, BAD_FDS};
  for (unsigned i = 0; i < sizeof errors / sizeof *errors; i++)
    check(errors[i], READ_FAILED, NULL, NULL);
  assert(observe_darwin(deadline, NULL, NULL).status == READ_FAILED);
  mode = NORMAL;
  struct scratch *s = calloc(1, sizeof *s);
  assert(s);
  s->remaining = 1;
  const char *none[2] = {NULL, NULL};
  assert(scan(s, &e, deadline, matches, none) == CAPPED);
  free(s);
#ifdef __APPLE__
  // Only query paths for this process and its disposable child. Pipes
  // synchronize observations without sleeps. Parent exit also releases it.
  int ready[2], commands[2];
  assert(pipe(ready) == 0 && pipe(commands) == 0);
  assert(mkdir("child", 0700) == 0);
  char cwd[1024], file[1024], byte;
  int anchor = open(".", O_RDONLY);
  int dir = open("child", O_RDONLY);
  int fd = open("control", O_CREAT | O_EXCL | O_RDONLY, 0600);
  assert(anchor >= 0 && dir >= 0 && fd >= 0);
  assert(fcntl(dir, F_GETPATH, cwd) == 0 && fcntl(fd, F_GETPATH, file) == 0);
  child = fork();
  assert(child >= 0);
  if (!child) {
    alarm(4);
    close(ready[0]);
    close(commands[1]);
    if (fchdir(dir) || write(ready[1], "r", 1) != 1 ||
        read(commands[0], &byte, 1) != 1 || close(fd) ||
        write(ready[1], "c", 1) != 1) _exit(1);
    _exit(read(commands[0], &byte, 1) == 0 ? 0 : 1);
  }
  close(ready[1]);
  close(commands[0]);
  assert(close(dir) == 0 && close(fd) == 0);
  assert(read(ready[0], &byte, 1) == 1 && byte == 'r');
  check(NATIVE, ACTIVE, cwd, NULL);
  check(NATIVE, ACTIVE, NULL, file);
  assert(write(commands[1], "c", 1) == 1);
  assert(read(ready[0], &byte, 1) == 1 && byte == 'c');
  e = check(NATIVE, SCOPED_SAMPLE, NULL, file);
  assert(e.same_uid == 2 && e.cwd == 4 && e.vnode >= 4);
  close(commands[1]);
  close(ready[0]);
  int status;
  assert(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  assert(close(anchor) == 0);
#endif
  return 0;
}
