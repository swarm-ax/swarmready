#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#include <libproc.h>
#else
// Linux exercises the policy with synthetic records only.
#include <stdint.h>
enum { PROC_ALL_PIDS, PROC_PIDTBSDINFO, PROC_PIDVNODEPATHINFO, PROC_PIDLISTFDS,
       PROC_PIDFDVNODEPATHINFO, PROX_FDTYPE_VNODE };
struct proc_bsdinfo { uint32_t pbi_pid, pbi_uid, pbi_start_tvsec, pbi_start_tvusec; };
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
#define proc_listpids fixture_list
#define proc_pidinfo fixture_info
#define proc_pidfdinfo fixture_fd
#include "darwin-process.c"
#undef proc_listpids
#undef proc_pidinfo
#undef proc_pidfdinfo

enum scenario {
  NORMAL, OTHER, DENIED, EXITED, SHORT_ID, REUSED, LOST_ID, BAD_CWD, NO_CWD,
  EMPTY, SHORT_LIST, FD_CAP, FD_CHANGE, FD_DENIED, FD_ERROR, BAD_PATH, FULL_PATH,
  PID_CAP, PID_CHANGE, PID_SHORT, DUPLICATE, NATIVE
};
static enum scenario mode;
static unsigned lists, identities, descriptors_read;
static uint64_t deadline;

static int fixture_list(unsigned type, unsigned arg, void *buffer, int size) {
  assert(type == PROC_ALL_PIDS && arg == 0);
  pid_t *list = buffer;
#ifdef __APPLE__
  if (mode == NATIVE) {
    int bytes = proc_listpids(type, arg, buffer, size);
    assert(bytes > 0 && bytes < size && bytes % sizeof(pid_t) == 0);
    bool found = false;
    for (int i = 0; i < bytes / (int)sizeof(pid_t); i++)
      if (list[i] == getpid()) found = true;
    assert(found);
  }
#endif
  list[0] = getpid();
  if (mode == OTHER || mode == DENIED) {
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
  assert((pid == getpid() || pid == 0) && arg == 0);
#ifdef __APPLE__
  if (mode == NATIVE) return proc_pidinfo(pid, flavor, arg, buffer, size);
#endif
  if (flavor == PROC_PIDTBSDINFO) {
    struct proc_bsdinfo *b = buffer;
    identities++;
    if ((mode == DENIED && !pid) || (mode == LOST_ID && identities == 2)) { errno = EPERM; return 0; }
    if (mode == EXITED) { errno = ESRCH; return 0; }
    b->pbi_pid = pid;
    b->pbi_uid = getuid() + (mode == OTHER && !pid);
    b->pbi_start_tvusec = mode == REUSED ? identities : 1;
    return size - (mode == SHORT_ID);
  }
  if (flavor == PROC_PIDVNODEPATHINFO) {
    struct proc_vnodepathinfo *d = buffer;
    if (mode == NO_CWD) { errno = EACCES; return 0; }
    if (mode != BAD_CWD) strcpy(d->pvi_cdir.vip_path, "/cwd");
    return size;
  }
  assert(flavor == PROC_PIDLISTFDS);
  struct proc_fdinfo *f = buffer;
  descriptors_read++;
  if (mode == EMPTY) return 0;
  if (mode == SHORT_LIST) return 1;
  if (mode == FD_CAP) return size;
  f->proc_fd = mode == FD_CHANGE ? (int)descriptors_read : 1;
  f->proc_fdtype = PROX_FDTYPE_VNODE;
  return sizeof *f;
}

static int fixture_fd(pid_t pid, int fd, int flavor, void *buffer, int size) {
  assert(pid == getpid() && fd >= 0 && flavor == PROC_PIDFDVNODEPATHINFO);
#ifdef __APPLE__
  if (mode == NATIVE) return proc_pidfdinfo(pid, fd, flavor, buffer, size);
#endif
  if (mode == FD_DENIED) { errno = EACCES; return 0; }
  if (mode == FD_ERROR) { errno = EBADF; return 0; }
  struct vnode_fdinfowithpath *v = buffer;
  strcpy(v->pvip.vip_path, "/file");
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
  lists = identities = descriptors_read = 0;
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
  assert(e.same_uid == 1 && e.cwd == 1 && e.vnode == 1 && lists == 2);
  check(NORMAL, ACTIVE, "/cwd", NULL);
  check(NORMAL, ACTIVE, NULL, "/file");
  assert(check(OTHER, SCOPED_SAMPLE, NULL, NULL).other_uid == 1 && descriptors_read == 2);
  assert(check(DENIED, SCOPED_SAMPLE, NULL, NULL).denied_identity == 1 && descriptors_read == 2);
  assert(check(EXITED, CHANGED, NULL, NULL).exited == 1);
  assert(check(FD_DENIED, SCOPED_SAMPLE, NULL, NULL).denied_path == 1);
  check(PID_CAP, CAPPED, NULL, NULL);
  check(FD_CAP, CAPPED, NULL, NULL);
  check(PID_CHANGE, CHANGED, NULL, NULL);
  check(FD_CHANGE, CHANGED, NULL, NULL);
  check(REUSED, CHANGED, NULL, NULL);
  enum scenario errors[] = {SHORT_ID, LOST_ID, BAD_CWD, NO_CWD, EMPTY, SHORT_LIST,
                            FD_ERROR, BAD_PATH, FULL_PATH, PID_SHORT, DUPLICATE};
  for (unsigned i = 0; i < sizeof errors / sizeof *errors; i++)
    check(errors[i], READ_FAILED, NULL, NULL);
#ifdef __APPLE__
  // Only inspect this disposable process, never the runner's other processes.
  char cwd[1024], file[1024];
  assert(getcwd(cwd, sizeof cwd));
  // Keep a known vnode open even if all three standard streams are pipes.
  int anchor = open(".", O_RDONLY);
  assert(anchor >= 0);
  int fd = open("control", O_CREAT | O_EXCL | O_RDONLY, 0600);
  assert(fd >= 0 && fcntl(fd, F_GETPATH, file) == 0);
  check(NATIVE, ACTIVE, cwd, NULL);
  check(NATIVE, ACTIVE, NULL, file);
  assert(close(fd) == 0);
  e = check(NATIVE, SCOPED_SAMPLE, NULL, file);
  assert(e.same_uid == 1 && e.cwd == 1 && e.vnode >= 1);
  assert(close(anchor) == 0);
#endif
  return 0;
}
