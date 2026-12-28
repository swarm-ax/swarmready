#if defined(__linux__)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif

#include "posix-proc.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__linux__)
#include <sys/statfs.h>
#include <sys/syscall.h>
#elif defined(__APPLE__)
#include <spawn.h>
#else
#error "Unsupported POSIX transport target"
#endif

enum {
  MAX_BYTES = 16 * 1024 * 1024,
  MAX_STDERR = 64 * 1024,
  OVERFLOW_GRACE_MS = 100,
  MAX_FRAME = 1024 * 1024,
  MAX_STRINGS = 4096,
  MAX_FDS = 16,
  MAX_PROCS = 32,
  IO_CHUNK = 16 * 1024,
  IO_BUDGET = 64 * 1024,
};

enum channel { EXEC, ERR, OUT, IN, CHANNELS };

struct spec {
  uint32_t mode, flags, stdout_limit, stderr_limit, timeout, keep, argc, envc;
  int stdin_fd, keep_fds[MAX_FDS];
  char *cwd, *path, *witness, **argv, **envp;
  uint8_t *frame;
  char **strings;
};

struct proc {
  int32_t id;
  pid_t pid, pgid;
  int fd[CHANNELS];
  uint64_t deadline, overflow_deadline;
  uint32_t mode, flags;
  uint8_t *input, *out, *err;
  size_t sent, input_len, out_len, out_cap, out_limit, err_len, err_next, err_limit;
  int state, result_flags, exit_code, signal, error, signal_error;
  bool stopping, reaping, closing;
};

// Only the caller's event loop accesses this table. Closed handles awaiting
// waitpid occupy their slot until reaped and carry no buffer or pipe.
static struct proc procs[MAX_PROCS];
static int32_t next_id;

static int close_fd(int *fd) {
  int value = *fd;
  *fd = -1;
  return value >= 0 && close(value) == -1 ? errno : 0;
}

static uint32_t get_u32(const uint8_t *p) {
  return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static void put_u32(uint8_t *p, uint32_t value) {
  for (unsigned i = 0; i < 4; ++i) p[i] = (uint8_t)(value >> (8 * i));
}

static char *take_string(uint8_t **p, const uint8_t *end) {
  if (end - *p < 4) return NULL;
  size_t size = get_u32(*p);
  *p += 4;
  if (!size || size > (size_t)(end - *p) || memchr(*p, 0, size) != *p + size - 1) return NULL;
  char *value = (char *)*p;
  *p += size;
  return value;
}

static bool configured_env_name(const char *entry, const char *equal) {
  if (entry == equal) return false;
  for (const char *c = entry; c < equal; ++c)
    if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || *c == '_' ||
          (c != entry && *c >= '0' && *c <= '9')))
      return false;
  return true;
}

static int parse_spec(struct spec *s, const uint8_t *frame, size_t size, size_t input_len) {
  if (size < 36 || size > MAX_FRAME) return EINVAL;
  s->mode = get_u32(frame);
  s->flags = get_u32(frame + 4);
  uint32_t stdin_fd = get_u32(frame + 8);
  s->stdout_limit = get_u32(frame + 12);
  s->stderr_limit = get_u32(frame + 16);
  s->timeout = get_u32(frame + 20);
  s->keep = get_u32(frame + 24);
  s->argc = get_u32(frame + 28);
  s->envc = get_u32(frame + 32);
  const uint32_t configured = SR_UMASK_077 | SR_STDERR_NULL | SR_OVERFLOW_GRACE;
  const uint32_t observer_only = configured | SR_WITNESS_FILE;
#if defined(__APPLE__)
  // The deferred shell must not receive the configured command's environment.
  if (s->flags & configured) return ENOTSUP;
#endif
  if (s->mode > SR_MUTATOR || (s->flags & ~(SR_STRICT | SR_INPUT | SR_STDIN_FD | observer_only)) ||
      (s->mode == SR_MUTATOR && (s->flags & observer_only)) ||
      ((s->flags & SR_STDERR_NULL) && ((s->flags & SR_STRICT) || s->stderr_limit)) ||
      ((s->flags & SR_OVERFLOW_GRACE) && (!s->stdout_limit || s->stdout_limit == MAX_BYTES)) ||
      s->stdout_limit > MAX_BYTES || s->stderr_limit > MAX_STDERR ||
      !s->timeout || s->timeout > INT_MAX || s->keep > MAX_FDS ||
      !s->argc || s->argc > MAX_STRINGS || s->envc > MAX_STRINGS ||
      size < 36 + 4 * s->keep || input_len > MAX_BYTES ||
      (!(s->flags & SR_INPUT) && input_len) ||
      ((s->flags & SR_STDIN_FD) ? (stdin_fd > INT_MAX || (s->flags & SR_INPUT)) :
                                stdin_fd != UINT32_MAX) ||
      (s->mode == SR_OBSERVER && (s->keep || (s->flags & SR_STDIN_FD))))
    return EINVAL;
  s->stdin_fd = s->flags & SR_STDIN_FD ? (int)stdin_fd : -1;
  for (uint32_t i = 0; i < s->keep; ++i) {
    uint32_t fd = get_u32(frame + 36 + 4 * i);
    if (fd < 3 || fd > INT_MAX) return EINVAL;
    s->keep_fds[i] = (int)fd;
  }
  s->frame = malloc(size);
  // The Darwin local shell can prepend up to six arguments.
  s->strings = calloc(6 + s->argc + 1 + s->envc + 1, sizeof(char *));
  if (!s->frame || !s->strings) return ENOMEM;
  memcpy(s->frame, frame, size);
  uint8_t *p = s->frame + 36 + 4 * s->keep;
  const uint8_t *end = s->frame + size;
  s->cwd = take_string(&p, end);
  s->path = take_string(&p, end);
  if (!s->cwd || s->cwd[0] != '/' || !s->path || s->path[0] != '/') return EINVAL;
  if (s->flags & SR_WITNESS_FILE) {
    s->witness = take_string(&p, end);
    if (!s->witness || s->witness[0] != '/') return EINVAL;
  }
  s->argv = s->strings + 6;
  s->envp = s->argv + s->argc + 1;
  for (uint32_t i = 0; i < s->argc; ++i)
    if (!(s->argv[i] = take_string(&p, end))) return EINVAL;
  if (strcmp(s->path, s->argv[0])) return EINVAL;
  for (uint32_t i = 0; i < s->envc; ++i) {
    if (!(s->envp[i] = take_string(&p, end))) return EINVAL;
    const char *equal = strchr(s->envp[i], '=');
    static const char reserved[] = "SWARMREADY_WITNESS_LOCK=";
    if (!equal || ((s->flags & observer_only) &&
                   !strncmp(s->envp[i], reserved, sizeof reserved - 1)) ||
        ((s->flags & configured) && !configured_env_name(s->envp[i], equal)))
      return EINVAL;
  }
  return p == end ? 0 : EINVAL;
}

static uint64_t now_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) == -1) return 0;
  return (uint64_t)ts.tv_sec * 1000 + (unsigned long)ts.tv_nsec / 1000000 + 1;
}

static struct proc *lookup(int32_t id) {
  if (id <= 0) return NULL;
  for (size_t i = 0; i < MAX_PROCS; ++i)
    if (procs[i].id == id && !procs[i].closing) return &procs[i];
  return NULL;
}

static int make_pipe(int pair[2], int parent) {
#if defined(__linux__)
  if (pipe2(pair, O_CLOEXEC) == -1) return errno;
#else
  if (pipe(pair) == -1) return errno;
  for (int i = 0; i < 2; ++i)
    if (fcntl(pair[i], F_SETFD, FD_CLOEXEC) == -1) return errno;
  if (parent == 1 && fcntl(pair[1], F_SETNOSIGPIPE, 1) == -1) return errno;
#endif
  return fcntl(pair[parent], F_SETFL, O_NONBLOCK) == -1 ? errno : 0;
}

static int relocate(int *fd, int floor) {
  if (*fd < 0 || *fd >= floor) return 0;
  int copy = fcntl(*fd, F_DUPFD_CLOEXEC, floor);
  if (copy == -1) return errno;
  close_fd(fd);
  *fd = copy;
  return 0;
}

static bool config_path(int fd, char path[PATH_MAX]) {
#if defined(__APPLE__)
  if (fcntl(fd, F_GETPATH, path) == -1 || !memchr(path, 0, PATH_MAX)) return false;
#else
  char name[64];
  snprintf(name, sizeof(name), "/proc/self/fd/%d", fd);
  ssize_t size = readlink(name, path, PATH_MAX);
  if (size <= 0 || size >= PATH_MAX) return false;
  path[size] = 0;
#endif
  return path[0] == '/';
}

static bool same_node(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

// Compare ancestor identities, since APFS aliases can have different spellings.
// Neither the canonical descriptor path nor an excluded name leaves the helper.
int32_t sr_config_outside(int32_t fd, const uint8_t *name, size_t n,
                          const uint8_t *root, size_t r) {
  if (fd < 3 || sr_fd_cloexec(fd) != 1 || !name || n < 2 || name[0] != '/' ||
      memchr(name, 0, n) != name + n - 1 || !root || !r ||
      (r > 1 && root[0] != '/') || memchr(root, 0, r) != root + r - 1) return 0;
  struct stat opened, listed, excluded;
  char path[PATH_MAX], check[PATH_MAX];
  if (fstat(fd, &opened) || !S_ISREG(opened.st_mode) || opened.st_uid != geteuid() ||
      opened.st_nlink != 1 || (opened.st_mode & 0022) || !config_path(fd, path) ||
      lstat(path, &listed) || !same_node(&opened, &listed)) return 0;
  if (r > 1) {
    if (stat((const char *)root, &excluded) || !S_ISDIR(excluded.st_mode)) return 0;
    strcpy(check, path);
    for (;;) {
      char *slash = strrchr(check, '/');
      if (!slash) return 0;
      slash[slash == check ? 1 : 0] = 0;
      if (lstat(check, &listed) || !S_ISDIR(listed.st_mode) ||
          same_node(&listed, &excluded)) return 0;
      if (slash == check) break;
    }
    if (stat((const char *)root, &listed) || !same_node(&listed, &excluded)) return 0;
  }
  return config_path(fd, check) && !strcmp(path, check) &&
         !lstat((const char *)name, &listed) && same_node(&listed, &opened) &&
         listed.st_uid == opened.st_uid && listed.st_mode == opened.st_mode &&
         listed.st_nlink == 1;
}

static int lock_description(int fd, int mode, const char *path) {
  struct stat opened, listed;
  if (fstat(fd, &opened) == -1) return -errno;
  if (!S_ISREG(opened.st_mode) || opened.st_uid != geteuid() || (opened.st_mode & 0077))
    return -EACCES;
  if (flock(fd, mode | LOCK_NB) == -1) return errno == EWOULDBLOCK ? 1 : -errno;
  if (lstat(path, &listed) == -1) return -errno;
  if (listed.st_dev != opened.st_dev || listed.st_ino != opened.st_ino ||
      listed.st_uid != opened.st_uid || listed.st_mode != opened.st_mode)
    return -EAGAIN;
  return 0;
}

int32_t sr_lock_fd(int32_t fd, int32_t exclusive, const uint8_t *path, size_t length) {
  if (fd < 3 || (exclusive != 0 && exclusive != 1) || !path || length < 2 ||
      path[0] != '/' || memchr(path, 0, length) != path + length - 1)
    return -EINVAL;
  int flags = sr_fd_cloexec(fd);
  if (flags != 1) return flags < 0 ? flags : -EINVAL;
  return lock_description(fd, exclusive ? LOCK_EX : LOCK_SH, (const char *)path);
}

#if defined(__linux__)
static void child_fail(int fd, int error) {
  // Only one int fits in an otherwise empty pipe. Closing or killing the
  // parent can interrupt the write, in which case the child still exits.
  ssize_t ignored = write(fd, &error, sizeof(error));
  (void)ignored;
  _exit(127);
}

// The fallback enumerates the actual open descriptors, including any above
// the soft limit. Use raw getdents64 instead of libc's directory allocation
// after fork.
static int close_extra(int floor, int error_fd) {
  // Only the exec error pipe stays open until exec. Closing unrelated FDs
  // here prevents a stalled chdir or exec from retaining someone else's lock.
  if ((floor == error_fd ||
       syscall(SYS_close_range, (unsigned)floor, (unsigned)error_fd - 1, 0) == 0) &&
      syscall(SYS_close_range, (unsigned)error_fd + 1, UINT_MAX, 0) == 0)
    return 0;
  if (errno != ENOSYS && errno != EINVAL) return errno;
  int dir = open("/proc/self/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dir == -1) return errno;
  struct statfs fs;
  if (fstatfs(dir, &fs) == -1) return errno;
  if (fs.f_type != 0x9fa0) return EIO; // PROC_SUPER_MAGIC
  uint8_t buffer[4096];
  long len;
  while ((len = syscall(SYS_getdents64, dir, buffer, sizeof(buffer))) > 0) {
    for (long pos = 0; pos < len;) {
      // linux_dirent64 has fixed offsets for d_reclen and d_name.
      if (len - pos < 20) return EIO;
      uint16_t reclen;
      memcpy(&reclen, buffer + pos + 16, sizeof(reclen));
      if (reclen < 20 || reclen > len - pos) return EIO;
      const uint8_t *name = buffer + pos + 19;
      uint32_t fd = 0;
      bool numeric = *name != 0;
      for (const uint8_t *p = name; p < buffer + pos + reclen && *p; ++p) {
        if (*p < '0' || *p > '9' || fd > (INT_MAX - 9) / 10) {
          numeric = false;
          break;
        }
        fd = 10 * fd + *p - '0';
      }
      if (numeric && fd >= (unsigned)floor && (int)fd != dir && (int)fd != error_fd) {
        if (close((int)fd) == -1 && errno != EINTR && errno != EBADF) return errno;
      }
      pos += reclen;
    }
  }
  if (len == -1) return errno;
  return close_fd(&dir);
}

static int spawn_child(struct proc *p, const struct spec *s, int fds[], int error_fd) {
  sigset_t all, old;
  sigfillset(&all);
  int error = pthread_sigmask(SIG_SETMASK, &all, &old);
  if (error) return error;
  pid_t pid = fork();
  if (pid == 0) {
    if (setsid() == -1) child_fail(error_fd, errno);
    if (s->flags & SR_UMASK_077) umask(0077);
    int floor = 3 + (int)s->keep + (s->witness != NULL);
    for (int i = 0; i < floor; ++i) {
      int src = fds[i];
      if (src < 0) src = open("/dev/null", O_CLOEXEC | (i == STDIN_FILENO ? O_RDONLY : O_WRONLY));
      if (src == -1 || (src == i ? fcntl(i, F_SETFD, 0) : dup2(src, i)) == -1)
        child_fail(error_fd, errno);
    }
    int err = close_extra(floor, error_fd);
    if (err) child_fail(error_fd, err);
    struct sigaction action = { .sa_handler = SIG_DFL };
    sigemptyset(&action.sa_mask);
    for (int sig = 1; sig < NSIG; ++sig)
      if (sig != SIGKILL && sig != SIGSTOP && sigaction(sig, &action, NULL) == -1 && errno != EINVAL)
        child_fail(error_fd, errno);
    sigset_t empty;
    sigemptyset(&empty);
    if (sigprocmask(SIG_SETMASK, &empty, NULL) == -1 || chdir(s->cwd) == -1)
      child_fail(error_fd, errno);
    execve(s->path, s->argv, s->envp);
    child_fail(error_fd, errno);
  }
  error = pid == -1 ? errno : 0;
  if (pid > 0) p->pid = pid;
  int restored = pthread_sigmask(SIG_SETMASK, &old, NULL);
  return error ? error : restored;
}
#else
static int spawn_child(struct proc *p, const struct spec *s, int fds[], int error_fd) {
  (void)error_fd;
  posix_spawnattr_t attr;
  int error = posix_spawnattr_init(&attr);
  if (error) return error;
  posix_spawn_file_actions_t actions;
  error = posix_spawn_file_actions_init(&actions);
  if (error) {
    posix_spawnattr_destroy(&attr);
    return error;
  }
  sigset_t all, empty;
  sigfillset(&all);
  sigdelset(&all, SIGKILL);
  sigdelset(&all, SIGSTOP);
  sigemptyset(&empty);
  error = posix_spawnattr_setsigdefault(&attr, &all);
  if (!error) error = posix_spawnattr_setsigmask(&attr, &empty);
  if (!error) error = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID |
                      POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK);
  for (int i = 0; !error && i < 3 + (int)s->keep + (s->witness != NULL); ++i)
    error = fds[i] < 0 ? posix_spawn_file_actions_addopen(&actions, i, "/dev/null", O_RDONLY, 0) :
                         posix_spawn_file_actions_adddup2(&actions, fds[i], i);
  if (s->mode == SR_MUTATOR) {
    if (!error) error = posix_spawn_file_actions_addchdir_np(&actions, s->cwd);
    pid_t pid;
    if (!error) error = posix_spawn(&pid, s->path, &actions, &attr, s->argv, s->envp);
    if (!error) p->pid = pid;
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
    return error;
  }
  // Spawn only a local executable. The shell changes directory and execs the
  // resolved path after posix_spawn returns, even if either mount stalls.
  char **argv = s->strings;
  argv[0] = "/bin/sh";
  argv[1] = "-c";
  argv[2] = "CDPATH=; cd -P -- \"$1\" || exit 127; shift; exec \"$@\"";
  argv[3] = "observer";
  argv[4] = s->cwd;
  argv[5] = s->path;
  memmove(argv + 6, s->argv + 1, s->argc * sizeof(char *));
  if (!error) {
    pid_t pid;
    error = posix_spawn(&pid, "/bin/sh", &actions, &attr, argv, s->envp);
    if (!error) p->pid = pid;
  }
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attr);
  return error;
}
#endif

// Only signal while p->pid is pinned by our live or unreaped child. Signal
// the PID first on cancellation, so a Linux child racing setsid either dies
// before it can spawn descendants or has a group for the second signal.
static int signal_pid(pid_t target) {
  return kill(target, SIGKILL) == -1 && errno != ESRCH ? errno : 0;
}

int32_t sr_fd_cloexec(int32_t fd) {
  int flags = fcntl(fd, F_GETFD);
  return flags == -1 ? -errno : (flags & FD_CLOEXEC) != 0;
}

int32_t sr_process_group(int32_t pid) {
  // -1 certifies that the process vanished. Other errors carry no evidence.
  pid_t group = getpgid(pid);
  return group >= 0 ? group : errno == ESRCH ? -1 : -2;
}

static int reap(struct proc *p) {
  int status;
  pid_t result = waitpid(p->pid, &status, WNOHANG);
  if (result > 0) {
    p->pid = 0;
    p->exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    p->signal = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
    p->result_flags |= SR_REAPED;
    return 0;
  }
  if (!result || errno == EINTR) return EAGAIN;
  int error = errno;
  if (error == ECHILD) p->pid = 0;
  return error;
}

static bool group_present(pid_t pgid) {
  // After reaping, a reused ID can only cause a conservative refusal. Never
  // send a signal to this number after the child has been reaped.
  return kill(-pgid, 0) == 0 || errno != ESRCH;
}

static void stop(struct proc *p) {
  if (p->stopping) return;
  p->stopping = true;
  for (int i = 0; i < CHANNELS; ++i) close_fd(&p->fd[i]);
  if (!p->pid) return;
  pid_t pid = p->pid;
  int error = signal_pid(pid);
  p->signal_error = signal_pid(-pid);
  if (!p->signal_error) p->signal_error = error;
  reap(p);
}

static void fail(struct proc *p, int error) {
  p->state = SR_FAILED;
  p->error = error;
  if (error == ETIMEDOUT) p->result_flags |= SR_TIMEOUT;
  stop(p);
}

int32_t sr_proc_reap(void) {
  int pending = 0;
  for (size_t i = 0; i < MAX_PROCS; ++i) {
    struct proc *p = &procs[i];
    if (!p->closing) continue;
    if (p->pid) reap(p);
    if (p->pid) ++pending;
    else *p = (struct proc){0};
  }
  return pending;
}

static int local_witness(const char *path) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd == -1) return -errno;
  int result = lock_description(fd, LOCK_EX, path);
  if (!result) return fd;
  close_fd(&fd);
  return result == 1 ? -EWOULDBLOCK : result;
}

static int start_child(struct proc *p, const struct spec *s) {
  int pipes[CHANNELS][2] = {{-1, -1}, {-1, -1}, {-1, -1}, {-1, -1}};
  int fds[3 + MAX_FDS + 1];
  for (size_t i = 0; i < sizeof(fds) / sizeof(*fds); ++i) fds[i] = -1;
  int floor = 3 + (int)s->keep + (s->witness != NULL);
  int error = 0;
  // Validate every borrowed descriptor before allocating any new numbers.
  if (s->stdin_fd >= 0 && fcntl(s->stdin_fd, F_GETFD) == -1) return errno;
  for (uint32_t i = 0; i < s->keep; ++i) {
    int flags = sr_fd_cloexec(s->keep_fds[i]);
    if (flags != 1) return flags < 0 ? -flags : EINVAL;
  }
  for (int i = 0; i < 3 + (int)s->keep; ++i) {
    int src = i == 0 ? s->stdin_fd : i >= 3 ? s->keep_fds[i - 3] : -1;
    if (src >= 0 && (fds[i] = fcntl(src, F_DUPFD_CLOEXEC, floor)) == -1) {
      error = errno;
      goto cleanup;
    }
  }
  if (s->witness != NULL) {
    int fd = local_witness(s->witness);
    if (fd < 0) {
      error = -fd;
      goto cleanup;
    }
    fds[floor - 1] = fd;
    error = relocate(&fds[floor - 1], floor);
    if (error) goto cleanup;
  }
  for (int i = 0; i < CHANNELS; ++i) {
#if defined(__APPLE__)
    if (i == EXEC) continue;
#endif
    if (i == IN && !(s->flags & SR_INPUT)) continue;
    if (i == ERR && (s->flags & SR_STDERR_NULL)) continue;
    int parent = i == IN ? 1 : 0;
    error = make_pipe(pipes[i], parent);
    if (!error) error = relocate(&pipes[i][1 - parent], floor);
    if (error) goto cleanup;
    p->fd[i] = pipes[i][parent];
    pipes[i][parent] = -1;
  }
  if (s->flags & SR_INPUT) {
    fds[0] = pipes[IN][0];
    pipes[IN][0] = -1;
  }
  fds[1] = pipes[OUT][1];
  fds[2] = pipes[ERR][1];
  pipes[OUT][1] = pipes[ERR][1] = -1;
  error = spawn_child(p, s, fds, pipes[EXEC][1]);

cleanup:
  for (int i = 0; i < CHANNELS; ++i) {
    close_fd(&pipes[i][0]);
    close_fd(&pipes[i][1]);
  }
  for (int i = 0; i < floor; ++i) close_fd(&fds[i]);
  return error;
}

int32_t sr_proc_start(const uint8_t *frame, size_t size, const uint8_t *input, size_t input_len) {
  uint64_t start = now_ms();
  if (!start) return -EIO;
  struct sigaction reaping;
  if (sigaction(SIGCHLD, NULL, &reaping) == -1) return -errno;
  if (reaping.sa_handler == SIG_IGN || (reaping.sa_flags & SA_NOCLDWAIT)) return -ENOTSUP;
  sr_proc_reap();
  struct proc *p = NULL;
  for (size_t i = 0; i < MAX_PROCS && !p; ++i) if (!procs[i].id) p = &procs[i];
  if (!p || next_id == INT32_MAX) return -EAGAIN;
  *p = (struct proc){ .id = ++next_id, .fd = {-1, -1, -1, -1}, .exit_code = -1 };
  struct spec s = {0};
  int error = parse_spec(&s, frame, size, input_len);
  if (!error && input_len) {
    p->input = malloc(input_len);
    if (!p->input) error = ENOMEM;
    else memcpy(p->input, input, input_len);
  }
  if (!error && s.stderr_limit) {
    p->err = malloc(s.stderr_limit);
    if (!p->err) error = ENOMEM;
  }
  if (!error) {
    p->mode = s.mode;
    p->flags = s.flags;
    p->deadline = start + s.timeout;
    p->input_len = input_len;
    p->out_limit = s.stdout_limit + ((s.flags & SR_OVERFLOW_GRACE) != 0);
    p->err_limit = s.stderr_limit;
    uint64_t now = now_ms();
    if (!now || now >= p->deadline) error = now ? ETIMEDOUT : EIO;
    else error = start_child(p, &s);
    p->pgid = p->pid;
    if (!error && !input_len) error = close_fd(&p->fd[IN]);
  }
  free(s.frame);
  free(s.strings);
  if (error) {
    if (p->mode == SR_MUTATOR && p->pid) {
      fail(p, error);
      return p->id;
    }
    sr_proc_close(p->id);
    return -error;
  }
  return p->id;
}

int32_t sr_proc_pid(int32_t id) {
  const struct proc *p = lookup(id);
  return p ? p->pgid : 0;
}

static int capture(struct proc *p, enum channel channel, const uint8_t *data, size_t len) {
  if (channel == EXEC) {
    int error = EIO;
    if (len == sizeof(error)) memcpy(&error, data, len);
    return error > 0 ? error : EIO;
  }
  if (channel == ERR) {
    int error = p->flags & SR_STRICT ? EPROTO : 0;
    if (!p->err_limit) return error;
    if (len >= p->err_limit) {
      memcpy(p->err, data + len - p->err_limit, p->err_limit);
      p->err_len = p->err_limit;
      p->err_next = 0;
      return error;
    }
    size_t first = p->err_limit - p->err_next;
    if (first > len) first = len;
    memcpy(p->err + p->err_next, data, first);
    memcpy(p->err, data + first, len - first);
    p->err_next = (p->err_next + len) % p->err_limit;
    p->err_len += len;
    if (p->err_len > p->err_limit) p->err_len = p->err_limit;
    return error;
  }
  if (p->mode == SR_MUTATOR) return 0;
  if ((p->flags & SR_OVERFLOW_GRACE) && len >= p->out_limit - p->out_len) {
    len = p->out_limit - p->out_len;
    if (!p->overflow_deadline) {
      uint64_t now = now_ms();
      if (!now) return EIO;
      p->overflow_deadline = now + OVERFLOW_GRACE_MS;
    }
    if (!len) return 0;
  }
  if (len > p->out_limit - p->out_len) return EOVERFLOW;
  if (p->out_len + len > p->out_cap) {
    size_t cap = p->out_cap ? 2 * p->out_cap : IO_CHUNK;
    if (cap < p->out_len + len) cap = p->out_len + len;
    if (cap > p->out_limit) cap = p->out_limit;
    uint8_t *out = realloc(p->out, cap);
    if (!out) return ENOMEM;
    p->out = out;
    p->out_cap = cap;
  }
  memcpy(p->out + p->out_len, data, len);
  p->out_len += len;
  return 0;
}

static int drain(struct proc *p, enum channel channel, bool exited, bool *progress) {
  uint8_t data[IO_CHUNK];
  for (size_t total = 0; total < IO_BUDGET;) {
    ssize_t count = read(p->fd[channel], data, sizeof(data));
    if (count == 0) {
      *progress = true;
      return close_fd(&p->fd[channel]);
    }
    if (count < 0) {
      if (errno == EINTR) return 0;
      // With the leader already waitable an empty pipe with no EOF still
      // has a writer. Refuse immediately while the original PGID is pinned.
      if (errno == EAGAIN || errno == EWOULDBLOCK)
        return exited && !(channel == OUT && p->overflow_deadline) ? EBUSY : 0;
      return errno;
    }
    int error = capture(p, channel, data, (size_t)count);
    if (error) return error;
    total += (size_t)count;
    *progress = true;
  }
  return 0;
}

static ssize_t write_input(int fd, const uint8_t *data, size_t len) {
#if defined(__linux__)
  sigset_t set, all, old, pending;
  sigemptyset(&set);
  sigaddset(&set, SIGPIPE);
  sigfillset(&all);
  int error = pthread_sigmask(SIG_BLOCK, &all, &old);
  if (error) { errno = error; return -1; }
  ssize_t n = -1;
  error = 0;
  if (sigpending(&pending) == -1) error = errno;
  else {
    n = write(fd, data, len);
    if (n == -1) error = errno;
    if (error == EPIPE && !sigismember(&pending, SIGPIPE)) {
      const struct timespec zero = {0, 0};
      (void)sigtimedwait(&set, NULL, &zero);
    }
  }
  int restored = pthread_sigmask(SIG_SETMASK, &old, NULL);
  if (restored) { errno = restored; return -1; }
  errno = error;
  return n;
#else
  return write(fd, data, len);
#endif
}

static int send_input(struct proc *p, bool *progress) {
  size_t remaining = p->input_len - p->sent;
  if (remaining > IO_CHUNK) remaining = IO_CHUNK;
  ssize_t count = write_input(p->fd[IN], p->input + p->sent, remaining);
  if (count < 0) return errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK ? 0 : errno;
  if (!count) return EIO;
  p->sent += (size_t)count;
  *progress = true;
  if (p->sent != p->input_len) return 0;
  return close_fd(&p->fd[IN]);
}

static int step(struct proc *p, bool *progress) {
  uint64_t now = now_ms();
  if (!now || now >= p->deadline) return now ? ETIMEDOUT : EIO;
  siginfo_t info = {0};
  if (waitid(P_PID, (id_t)p->pid, &info, WEXITED | WNOHANG | WNOWAIT) == -1) {
    if (errno == EINTR) return 0;
    // An external reaper may have released the PID. Do not signal it.
    if (errno == ECHILD) p->pid = 0;
    return errno;
  }
  bool exited = info.si_pid != 0;
  if (exited) {
    p->exit_code = info.si_code == CLD_EXITED ? info.si_status : -1;
    p->signal = info.si_code == CLD_EXITED ? 0 : info.si_status;
  }
  struct pollfd fds[CHANNELS];
  for (int i = 0; i < CHANNELS; ++i)
    fds[i] = (struct pollfd){ .fd = p->fd[i], .events = i == IN ? POLLOUT : POLLIN };
  if (poll(fds, CHANNELS, 0) == -1) return errno == EINTR ? 0 : errno;
  for (int i = 0; i < CHANNELS; ++i) {
    if (p->fd[i] < 0) continue;
    if (fds[i].revents & POLLNVAL) return EBADF;
    if (!fds[i].revents && !exited) continue;
    int error = i == IN ? (exited ? EPIPE : send_input(p, progress)) :
                         drain(p, (enum channel)i, exited, progress);
    if (error) return error;
  }
  if (p->overflow_deadline && (exited || now >= p->overflow_deadline)) {
    if (p->fd[IN] >= 0) return EPIPE;
    if (exited && (p->exit_code != 0 || p->signal)) return EPROTO;
    p->result_flags |= SR_OVERFLOW_RESULT;
    p->state = SR_DONE;
    stop(p);
    return 0;
  }
  if (!exited) return 0;
  for (int i = 0; i < CHANNELS; ++i) if (p->fd[i] >= 0) return 0;

  // Keep the mutator leader waitable while the caller checks the group and
  // chooses cancellation or reaping.
  if (p->mode == SR_MUTATOR) {
    now = now_ms();
    if (!now || now >= p->deadline) return now ? ETIMEDOUT : EIO;
    p->state = SR_DONE;
    return 0;
  }
  pid_t pid = p->pid;
  int signal_error = signal_pid(-pid);
#if defined(__APPLE__)
  // XNU's POSIX killpg returns EPERM when the group contains only a zombie.
  // Require ESRCH on a presence check after reaping the pinned leader.
  if (signal_error && signal_error != EPERM) return signal_error;
#else
  if (signal_error) return signal_error;
#endif
  int error = reap(p);
  if (error == EAGAIN) return 0;
  if (error) return error;
  if (group_present(pid)) return signal_error ? signal_error : EBUSY;
  now = now_ms();
  if (!now || now >= p->deadline) return now ? ETIMEDOUT : EIO;
  p->state = SR_DONE;
  return 0;
}

int32_t sr_proc_step(int32_t id, uint8_t *meta, size_t len) {
  struct proc *p = lookup(id);
  if (!p || len != SR_META_SIZE) return -EINVAL;
  bool progress = false;
  if (p->state == SR_RUNNING) {
    int error = step(p, &progress);
    if (error) fail(p, error);
  } else if ((p->stopping || p->reaping) && p->pid) reap(p);
  int signal_error = p->signal_error;
#if defined(__APPLE__)
  if (signal_error == EPERM && !p->pid && !group_present(p->pgid)) signal_error = 0;
#endif
  const int flags = p->result_flags | (signal_error ? SR_SIGNAL_FAILED : 0);
  const int32_t fields[] = {p->state, flags, p->exit_code, p->signal, p->error,
                           (int32_t)p->out_len, (int32_t)p->err_len, progress};
  for (size_t i = 0; i < sizeof(fields) / sizeof(*fields); ++i)
    put_u32(meta + 4 * i, (uint32_t)fields[i]);
  return 0;
}

int32_t sr_proc_read_stdout(int32_t id, uint8_t *dst, size_t len, uint32_t offset) {
  const struct proc *p = lookup(id);
  if (!p || p->state != SR_DONE || offset > p->out_len || len > p->out_len - offset)
    return -EINVAL;
  if (len) memcpy(dst, p->out + offset, len);
  return (int32_t)len;
}

int32_t sr_proc_read_stderr(int32_t id, uint8_t *dst, size_t len, uint32_t offset) {
  const struct proc *p = lookup(id);
  if (!p || p->state == SR_RUNNING || offset > p->err_len || len > p->err_len - offset)
    return -EINVAL;
  if (len) {
    size_t start = (p->err_next + p->err_limit - p->err_len + offset) % p->err_limit;
    size_t first = p->err_limit - start;
    if (first > len) first = len;
    memcpy(dst, p->err + start, first);
    memcpy(dst + first, p->err, len - first);
  }
  return (int32_t)len;
}

int32_t sr_proc_cancel(int32_t id) {
  struct proc *p = lookup(id);
  if (!p) return -EINVAL;
  if (p->state == SR_RUNNING) fail(p, ECANCELED);
  else if (p->mode == SR_MUTATOR) stop(p);
  return 0;
}

int32_t sr_proc_reap_only(int32_t id) {
  struct proc *p = lookup(id);
  if (!p || p->mode != SR_MUTATOR || p->state != SR_DONE || p->stopping) return -EINVAL;
  p->reaping = true;
  for (int i = 0; i < CHANNELS; ++i) close_fd(&p->fd[i]);
  if (p->pid) reap(p);
  return 0;
}

void sr_proc_close(int32_t id) {
  struct proc *p = lookup(id);
  if (!p) return;
  // A pending reap-only handle stays non-destructive during deferred reap.
  if (!p->reaping) sr_proc_cancel(id);
  free(p->input);
  free(p->out);
  free(p->err);
  p->input = p->out = p->err = NULL;
  p->closing = true;
  if (!p->pid) *p = (struct proc){0};
}

void sr_proc_kill_all(void) {
  for (size_t i = 0; i < MAX_PROCS; ++i) {
    if (procs[i].reaping) sr_proc_cancel(procs[i].id);
    sr_proc_close(procs[i].id);
  }
  sr_proc_reap();
}

#include "darwin-inspect.c"
