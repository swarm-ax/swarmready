// Standalone fixture executable. Faults are injected only into this copy of
// the C transport. The FFI probe links the unchanged production archive.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__linux__)
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#endif

static int broken_read = -1;
static bool read_first_chunk;
static bool fail_alloc;
static pid_t unkillable;
static bool record_group_signal;
static int group_signal_error = -1;
static pid_t interrupted_wait;
static unsigned signal_attempts;

static ssize_t test_read(int fd, void *data, size_t len) {
  if (fd == broken_read && read_first_chunk) { errno = EIO; return -1; }
  ssize_t count = read(fd, data, len);
  if (fd == broken_read && count > 0) read_first_chunk = true;
  return count;
}

static int test_kill(pid_t pid, int signal) {
  if (signal) ++signal_attempts;
  if (unkillable && (pid == unkillable || pid == -unkillable) && signal == SIGKILL) {
    errno = EPERM;
    return -1;
  }
  int result = kill(pid, signal);
  if (record_group_signal && pid < 0 && signal == SIGKILL)
    group_signal_error = result == -1 ? errno : 0;
  return result;
}

static pid_t test_waitpid(pid_t pid, int *status, int options) {
  if (pid == interrupted_wait) {
    errno = EINTR;
    return -1;
  }
  return waitpid(pid, status, options);
}

static void *test_malloc(size_t n) {
  return fail_alloc ? NULL : malloc(n);
}

#if defined(__linux__)
static bool inspect_before_exec;
static int test_chdir(const char *path) {
  if (inspect_before_exec &&
      (fcntl(30, F_GETFD) != -1 || errno != EBADF || fcntl(31, F_GETFD) != -1 || errno != EBADF)) {
    errno = EBUSY;
    return -1;
  }
  return chdir(path);
}
#define chdir test_chdir
#endif

#if defined(__APPLE__) && defined(__aarch64__)
#include <libproc.h>
// Only this standalone test executable fixes the PID set. Query real
// identities, cwd, descriptor lists and vnode paths on both passes.
static int pair_pids(uint32_t type, uint32_t arg, void *out, int size) {
  pid_t pair[] = {getpid(), getppid()};
  if (type != PROC_ALL_PIDS || arg || size < (int)sizeof pair || pair[1] <= 1) return -1;
  memcpy(out, pair, sizeof pair);
  return sizeof pair;
}
#define proc_listpids pair_pids
#endif

#define read test_read
#define kill test_kill
#define waitpid test_waitpid
#define malloc test_malloc
#include "posix-proc.c"
#undef read
#undef kill
#undef waitpid
#undef malloc
#undef chdir

static void require(bool ok, const char *message) {
  if (ok) return;
  fprintf(stderr, "%s (errno %d)\n", message, errno);
  exit(1);
}

static void write_all(int fd, const uint8_t *value, size_t len) {
  while (len) {
    ssize_t count = write(fd, value, len);
    if (count < 0 && errno == EINTR) continue;
    require(count > 0, "fixture write");
    value += count;
    len -= (size_t)count;
  }
}

static void pause_ms(void) {
  const struct timespec delay = {.tv_nsec = 1000000};
  nanosleep(&delay, NULL);
}

static void path_for(char value[PATH_MAX], const char *prefix, const char *suffix) {
  int len = snprintf(value, PATH_MAX, "%s.%s", prefix, suffix);
  require(len > 0 && len < PATH_MAX, "fixture path");
}

static int lock_for(const char *prefix, const char *name) {
  char value[PATH_MAX];
  path_for(value, prefix, name);
  int fd = open(value, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  require(fd >= 0, "fixture lock open");
  return fd;
}

static bool lock_held(const char *prefix, const char *name) {
  int fd = lock_for(prefix, name);
  int result = flock(fd, LOCK_EX | LOCK_NB);
  require(result == 0 || errno == EWOULDBLOCK, "fixture contend");
  require(close(fd) == 0, "close fixture lock contender");
  return result == -1;
}

static void await_release(const char *prefix) {
  char path[PATH_MAX];
  path_for(path, prefix, "release");
  while (access(path, F_OK) != 0) pause_ms();
}

static void ready(const char *prefix, pid_t child) {
  char path[PATH_MAX], tmp[PATH_MAX], ids[128];
  path_for(path, prefix, "ready");
  path_for(tmp, prefix, "tmp");
  int fd = open(tmp, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
  require(fd >= 0, "fixture readiness open");
  int len = snprintf(ids, sizeof(ids), "%d %d\n", getpid(), child);
  require(len > 0 && (size_t)len < sizeof(ids), "fixture readiness PIDs");
  write_all(fd, (const uint8_t *)ids, (size_t)len);
  require(close(fd) == 0 && rename(tmp, path) == 0, "fixture readiness publish");
}

static void emit(size_t count);

static void group_child(const char *prefix, const char *mode) {
  require(getpid() == getpgrp() && getpid() == getsid(0), "isolated session and group");
  int hold = lock_for(prefix, "leader");
  require(flock(hold, LOCK_EX | LOCK_NB) == 0, "fixture leader lock");
  int notify[2];
  require(pipe(notify) == 0, "fixture handshake pipe");
  pid_t leader = getpid();
  pid_t leaf = fork();
  require(leaf >= 0, "fixture fork");
  if (!leaf) {
    close(notify[0]);
    close(hold);
    if (!strcmp(mode, "mutator")) {
      close(STDOUT_FILENO);
      close(STDERR_FILENO);
    }
    if (!strcmp(mode, "escaped"))
      require(setsid() == getpid(), "escaped grandchild session");
    else
      require(getpgrp() == leader && getsid(0) == leader, "grandchild group identity");
    int lock = lock_for(prefix, "leaf");
    require(flock(lock, LOCK_EX | LOCK_NB) == 0, "fixture grandchild lock");
    write_all(notify[1], (const uint8_t *)"r", 1);
    close(notify[1]);
    alarm(15);
    await_release(prefix);
    _exit(0);
  }
  close(notify[1]);
  uint8_t byte;
  require(read(notify[0], &byte, 1) == 1 && byte == 'r', "fixture grandchild readiness");
  close(notify[0]);
  ready(prefix, leaf);
  if (!strcmp(mode, "overflow")) {
    emit(70000);
    exit(0);
  }
  if (!strcmp(mode, "zero") || !strcmp(mode, "one") || !strcmp(mode, "escaped") ||
      !strcmp(mode, "adapter") || !strcmp(mode, "mutator")) {
    if (!strcmp(mode, "escaped") || !strcmp(mode, "adapter"))
      write_all(STDOUT_FILENO, (const uint8_t *)"{}", 2);
    exit(!strcmp(mode, "one"));
  }
  await_release(prefix);
  require(waitpid(leaf, NULL, 0) == leaf, "fixture wait");
}

static void check_file_path(int fd, const char *path) {
  struct stat inherited, reference;
  require(fstat(fd, &inherited) == 0 && stat(path, &reference) == 0 &&
          inherited.st_dev == reference.st_dev && inherited.st_ino == reference.st_ino,
          "fixture inherited inode");
}

static void check_file(int fd, const char *prefix, const char *name) {
  char path[PATH_MAX];
  path_for(path, prefix, name);
  check_file_path(fd, path);
}

static void lock_child(const char *prefix) {
  check_file(3, prefix, "lock-a");
  check_file(4, prefix, "lock-b");
  require(fcntl(30, F_GETFD) == -1 && errno == EBADF, "close unrelated inheritable fd");
  require(fcntl(31, F_GETFD) == -1 && errno == EBADF, "close unrelated CLOEXEC fd");
  uint8_t byte;
  require(read(STDIN_FILENO, &byte, 1) == 1 && byte == 255 &&
          read(STDIN_FILENO, &byte, 1) == 0, "inherit numeric stdin and EOF");
  ready(prefix, 0);
  await_release(prefix);
}

static void frame_string(uint8_t *frame, size_t *offset, const char *value) {
  size_t len = strlen(value) + 1;
  require(*offset + 4 + len <= 3 * PATH_MAX, "fixture frame length");
  put_u32(frame + *offset, (uint32_t)len);
  memcpy(frame + *offset + 4, value, len);
  *offset += 4 + len;
}

static int parse_witness_env(uint32_t flags, const char *entry) {
  uint8_t frame[3 * PATH_MAX] = {0};
  put_u32(frame + 4, flags | SR_WITNESS_FILE);
  put_u32(frame + 8, UINT32_MAX);
  put_u32(frame + 20, 1000);
  put_u32(frame + 28, 1);
  put_u32(frame + 32, 1);
  size_t size = 36;
  frame_string(frame, &size, "/");
  frame_string(frame, &size, "/bin/sh");
  frame_string(frame, &size, "/witness");
  frame_string(frame, &size, "/bin/sh");
  frame_string(frame, &size, entry);
  struct spec s = {0};
  int error = parse_spec(&s, frame, size, 0);
  free(s.frame);
  free(s.strings);
  return error;
}

static int launch_fixture(const char *exe, const char *mode, const char *arg, const char *extra,
                          int control, const int *fds, uint32_t timeout, bool mutator) {
  uint8_t frame[3 * PATH_MAX] = {0};
  put_u32(frame, mutator ? SR_MUTATOR : SR_OBSERVER);
  put_u32(frame + 4, control < 0 ? 0 : SR_STDIN_FD);
  put_u32(frame + 8, (uint32_t)control);
  put_u32(frame + 12, MAX_BYTES);
  put_u32(frame + 16, MAX_STDERR);
  put_u32(frame + 20, timeout);
  put_u32(frame + 24, fds ? 2 : 0);
  put_u32(frame + 28, 2 + (arg != NULL) + (extra != NULL));
  if (fds) {
    put_u32(frame + 36, (uint32_t)fds[0]);
    put_u32(frame + 40, (uint32_t)fds[1]);
  }
  size_t size = fds ? 44 : 36;
  frame_string(frame, &size, "/");
  frame_string(frame, &size, exe);
  frame_string(frame, &size, exe);
  frame_string(frame, &size, mode);
  if (arg) frame_string(frame, &size, arg);
  if (extra) frame_string(frame, &size, extra);
  return sr_proc_start(frame, size, NULL, 0);
}

static int launch(const char *exe, const char *mode, const char *arg,
                  int control, const int *fds, uint32_t timeout, bool mutator) {
  return launch_fixture(exe, mode, arg, NULL, control, fds, timeout, mutator);
}

static void drive(int id, uint8_t meta[SR_META_SIZE]) {
  require(id > 0, "fixture start");
  do {
    require(sr_proc_step(id, meta, SR_META_SIZE) == 0, "fixture step");
    if (get_u32(meta) != SR_RUNNING) return;
    pause_ms();
  } while (true);
}

static void emit(size_t count) {
  uint8_t chunk[8192];
  memset(chunk, 'a', sizeof(chunk));
  for (size_t done = 0; done < count;) {
    size_t n = count - done < sizeof(chunk) ? count - done : sizeof(chunk);
    write_all(STDOUT_FILENO, chunk, n);
    done += n;
  }
}

static void noisy_child(void) {
  emit(256 * 1024);
  uint8_t noise[997];
  for (size_t done = 0; done < 81920; done += sizeof(noise)) {
    size_t n = 81920 - done < sizeof(noise) ? 81920 - done : sizeof(noise);
    for (size_t i = 0; i < n; ++i) noise[i] = (uint8_t)((done + i) % 251);
    write_all(STDERR_FILENO, noise, n);
  }
}

static void admission_child(const char *prefix, const char *first, const char *second) {
  check_file_path(3, first);
  check_file_path(4, second);
  for (int fd = 5; fd < 64; ++fd)
    require(fcntl(fd, F_GETFD) == -1 && errno == EBADF, "only admission FDs survive exec");
  ready(prefix, 0);
  await_release(prefix);
}

static void hook_with_witness(const char *prefix, const char *witness) {
  check_file_path(3, witness);
  for (int fd = 4; fd <= 142; ++fd)
    require(fcntl(fd, F_GETFD) == -1 && errno == EBADF, "only witness FD survives exec");
  const char *secret = getenv("SWARMREADY_TEST_PRIVATE");
  require(secret && !strcmp(secret, "fixture-environment-token") &&
          !getenv("SWARMREADY_WITNESS_LOCK"), "configured hook environment");
  uint8_t buf[4096];
  size_t received = 0;
  ssize_t n;
  while ((n = read(STDIN_FILENO, buf, sizeof(buf))) > 0) {
    for (ssize_t i = 0; i < n; ++i) require(buf[i] == 'x', "exact hook stdin byte");
    received += (size_t)n;
  }
  require(n == 0 && received == 512 * 1024, "complete hook stdin then EOF");
  struct sigaction action;
  require(sigaction(SIGPIPE, NULL, &action) == 0 && action.sa_handler == SIG_DFL,
          "hook gets the default SIGPIPE disposition");
  write_all(STDERR_FILENO, (const uint8_t *)"fixture stderr token", 20);
  ready(prefix, 0);
  await_release(prefix);
  write_all(STDOUT_FILENO, (const uint8_t *)"{}", 2);
}

#if defined(__linux__)
// Keep a real same-group child alive during the supervisor's grace period.
// Fault only the supervisor's group SIGKILL; liveness probes, reaping, and
// all signals sent by the separate test harness still use the kernel.
static void refuse_group_kill(char *const argv[]) {
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_ABS | BPF_W, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_kill, 0, 5),
    BPF_STMT(BPF_LD | BPF_ABS | BPF_W, offsetof(struct seccomp_data, args[1])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SIGKILL, 0, 3),
    BPF_STMT(BPF_LD | BPF_ABS | BPF_W, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x80000000U, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = { .len = sizeof(filter) / sizeof(*filter), .filter = filter };
  require(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0, "fixture no-new-privileges");
  require(syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) == 0, "fixture seccomp");
  execv(argv[0], argv);
  require(false, "exec supervisor with group kill refusal");
}
#endif

static void test_faults(const char *exe, const char *prefix) {
  require(!parse_witness_env(0, "key.with-dash=value") &&
          !parse_witness_env(0, "BASH_FUNC_name%%=value") &&
          parse_witness_env(0, "SWARMREADY_WITNESS_LOCK=ambient") == EINVAL,
          "ordinary witness accepts caller names except the reserved lock");
#if defined(__linux__)
  require(!parse_witness_env(SR_UMASK_077, "KEY=value") &&
          parse_witness_env(SR_UMASK_077, "key.with-dash=value") == EINVAL &&
          parse_witness_env(SR_UMASK_077, "SWARMREADY_WITNESS_LOCK=ambient") == EINVAL,
          "configured environment remains restricted");
#else
  require(parse_witness_env(SR_UMASK_077, "KEY=value") == ENOTSUP,
          "configured Darwin commands remain disabled");
#endif
  uint8_t meta[SR_META_SIZE];
  struct sigaction ignored = {.sa_handler = SIG_IGN}, old;
  sigemptyset(&ignored.sa_mask);
  require(sigaction(SIGCHLD, &ignored, &old) == 0, "set automatic reaping");
  require(launch(exe, "ok", NULL, -1, NULL, 2000, false) == -ENOTSUP, "require PID ownership");
  require(sigaction(SIGCHLD, &old, NULL) == 0, "restore reaping");
  fail_alloc = true;
  require(launch(exe, "ok", NULL, -1, NULL, 2000, false) == -ENOMEM, "refuse failed allocation");
  fail_alloc = false;
  int id = launch(exe, "echo", "abc", -1, NULL, 2000, false);
  require(id > 0, "start read error fixture");
  broken_read = lookup(id)->fd[OUT];
  drive(id, meta);
  require(get_u32(meta) == SR_FAILED && get_u32(meta + 16) == EIO && get_u32(meta + 20) == 3,
          "permanent read error after partial bytes must not be EOF");
  broken_read = -1;
  sr_proc_close(id);
  id = launch("/swarmready-missing-fixture", "ok", NULL, -1, NULL, 2000, false);
  drive(id, meta);
#if defined(__linux__)
  require(get_u32(meta) == SR_FAILED && get_u32(meta + 16) == ENOENT, "report failed execve");
#else
  uint32_t state = get_u32(meta);
  int32_t code = (int32_t)get_u32(meta + 8);
  if (state != SR_DONE || (code != 126 && code != 127)) {
    fprintf(stderr, "Deferred exec returned state %u, exit %d, errno %u\n",
            state, code, get_u32(meta + 16));
    require(false, "report failed deferred exec");
  }
  printf("deferred exec state %u exit %d\n", state, code);
#endif
  sr_proc_close(id);

  id = launch(exe, "hold", prefix, -1, NULL, 200, true);
  require(id > 0, "start timeout fixture");
  unkillable = sr_proc_pid(id);
  drive(id, meta);
  require(get_u32(meta) == SR_FAILED &&
          get_u32(meta + 4) == (SR_TIMEOUT | SR_SIGNAL_FAILED),
          "report a timeout even when the mutator cannot yet exit");
  char path[PATH_MAX];
  path_for(path, prefix, "ready");
  require(access(path, F_OK) == 0 && kill(unkillable, 0) == 0, "surviving child is real");
  // Reap only after undoing the test fault, while the PID is still ours.
  require(kill(unkillable, SIGKILL) == 0, "stop faulted child");
  unkillable = 0;
  sr_proc_close(id);
  while (sr_proc_reap()) pause_ms();
}

static void test_emfile(const char *exe) {
  struct rlimit limit;
  require(getrlimit(RLIMIT_NOFILE, &limit) == 0 && limit.rlim_cur >= 7, "fixture rlimit");
  limit.rlim_cur = 7;
  require(setrlimit(RLIMIT_NOFILE, &limit) == 0, "lower fixture fd limit");
  int extra = open("/dev/null", O_RDONLY | O_CLOEXEC);
  require(extra >= 0, "fixture reserve fd");
  require(launch(exe, "ok", NULL, -1, NULL, 2000, false) == -EMFILE,
          "refuse pipe allocation failure");
  require(close(extra) == 0, "release fixture reserve");
  int fds[4];
  for (size_t i = 0; i < 4; ++i)
    require((fds[i] = open("/dev/null", O_RDONLY | O_CLOEXEC)) >= 0, "close partial pipe allocation");
  for (size_t i = 0; i < 4; ++i) close(fds[i]);
}

static void test_tail(const char *exe) {
  uint8_t meta[SR_META_SIZE], tail[MAX_STDERR];
  int id = launch(exe, "noisy", NULL, -1, NULL, 2000, true);
  drive(id, meta);
  require(get_u32(meta) == SR_DONE && get_u32(meta + 8) == 7 && get_u32(meta + 20) == 0,
          "drain mutator stdout and preserve exit status");
  require(get_u32(meta + 24) == sizeof(tail) &&
          sr_proc_read_stderr(id, tail, sizeof(tail), 0) == sizeof(tail), "bounded mutator tail");
  for (size_t i = 0; i < sizeof(tail); ++i)
    require(tail[i] == (81920 - sizeof(tail) + i) % 251, "exact mutator tail");
  sr_proc_close(id);
}

static void test_zombie_group(const char *exe) {
  uint8_t meta[SR_META_SIZE];
  int id = launch(exe, "ok", NULL, -1, NULL, 2000, false);
  record_group_signal = true;
  drive(id, meta);
  require(get_u32(meta) == SR_DONE && get_u32(meta + 8) == 0, "accept a lone exited leader");
  require(group_signal_error >= 0, "signal the group before reaping the leader");
  printf("lone leader group signal errno %d\n", group_signal_error);
  sr_proc_close(id);
}

static void test_reap_only(const char *exe, const char *prefix) {
  uint8_t meta[SR_META_SIZE];
  require(sr_proc_reap_only(0) == -EINVAL, "reject an invalid reap-only handle");
  int id = launch(exe, "ok", NULL, -1, NULL, 2000, false);
  drive(id, meta);
  require(get_u32(meta) == SR_DONE && sr_proc_reap_only(id) == -EINVAL,
          "reject reap-only on a completed observer");
  sr_proc_close(id);

  id = launch(exe, "ok", NULL, -1, NULL, 2000, true);
  require(id > 0 && sr_proc_reap_only(id) == -EINVAL, "reject reap-only on a running mutator");
  require(sr_proc_cancel(id) == 0 && sr_proc_step(id, meta, sizeof(meta)) == 0 &&
          get_u32(meta) == SR_FAILED && sr_proc_reap_only(id) == -EINVAL,
          "reject reap-only on a failed mutator");
  sr_proc_close(id);

  id = launch(exe, "ok", NULL, -1, NULL, 2000, true);
  drive(id, meta);
  require(get_u32(meta) == SR_DONE, "finish the cancellable mutator");
  interrupted_wait = sr_proc_pid(id);
  require(sr_proc_reap_only(id) == 0, "start reap-only before explicit cancellation");
  unsigned before = signal_attempts;
  require(sr_proc_cancel(id) == 0 && sr_proc_reap_only(id) == -EINVAL,
          "reject reap-only after explicit cancellation");
  sr_proc_kill_all();
  require(signal_attempts == before + 2, "explicit cancellation can still signal the pinned group");
  interrupted_wait = 0;
  sr_proc_reap();

  id = launch(exe, "ok", NULL, -1, NULL, 2000, true);
  drive(id, meta);
  pid_t pid = sr_proc_pid(id);
  before = signal_attempts;
  interrupted_wait = pid;
  require(get_u32(meta) == SR_DONE && sr_proc_reap_only(id) == 0 && sr_proc_pid(id) == pid,
          "leave the leader pinned on EINTR");
  interrupted_wait = 0;
  require(sr_proc_step(id, meta, sizeof(meta)) == 0 && get_u32(meta + 4) == SR_REAPED &&
          get_u32(meta + 8) == 0 && get_u32(meta + 12) == 0 && sr_proc_reap_only(id) == 0,
          "retry reap-only and preserve the exact exit status");
  require(kill(-pid, 0) == -1 && errno == ESRCH, "the lone leader's group is absent");
  sr_proc_close(id);
  sr_proc_kill_all();
  require(signal_attempts == before, "collect and close without signaling the reaped leader");

  id = launch_fixture(exe, "group", prefix, "mutator", -1, NULL, 2000, true);
  drive(id, meta);
  pid = sr_proc_pid(id);
  before = signal_attempts;
  interrupted_wait = pid;
  struct proc *p = lookup(id);
  require(get_u32(meta) == SR_DONE && lock_held(prefix, "leaf") && sr_proc_reap_only(id) == 0,
          "begin reaping a leader with a live peer");
  sr_proc_close(id);
  sr_proc_kill_all();
  require(p->closing && p->pid == pid && sr_proc_reap_only(id) == -EINVAL && signal_attempts == before,
          "close a pending reap without canceling the group");
  interrupted_wait = 0;
  sr_proc_reap();
  require(p->id == 0 && kill(-pid, 0) == 0 && lock_held(prefix, "leaf") && signal_attempts == before,
          "deferred reap leaves the peer alive and holding its lock");
  char path[PATH_MAX];
  path_for(path, prefix, "release");
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  require(fd >= 0 && close(fd) == 0, "release the live peer fixture");
  const uint64_t deadline = now_ms() + 1000;
  while (lock_held(prefix, "leaf")) {
    require(now_ms() < deadline, "peer released its lock");
    pause_ms();
  }
}

static int try_lock(int fd, int exclusive, const char *prefix, const char *name) {
  char path[PATH_MAX];
  path_for(path, prefix, name);
  return sr_lock_fd(fd, exclusive, (const uint8_t *)path, strlen(path) + 1);
}

static int verify_config(int fd, const char *name, const char *root) {
  return sr_config_outside(fd, (const uint8_t *)name, strlen(name) + 1,
                           (const uint8_t *)root, strlen(root) + 1);
}

static void test_config(const char *prefix) {
  char name[PATH_MAX], outside[PATH_MAX], alias[PATH_MAX], moved[PATH_MAX];
  path_for(name, prefix, "owner");
  path_for(outside, prefix, "outside");
  path_for(alias, prefix, "alias");
  path_for(moved, prefix, "moved");
  int fd = lock_for(prefix, "owner");
  require(mkdir(outside, 0700) == 0 && symlink(".", alias) == 0, "config directories");
  require(verify_config(fd, name, outside) == 1, "accept config outside excluded tree");
  require(!verify_config(fd, name, alias), "reject ancestor through directory alias");
  require(!verify_config(fd, name, moved), "reject unverifiable excluded root");
  require(rename(name, moved) == 0, "move open config");
  int replacement = lock_for(prefix, "owner");
  require(!verify_config(fd, name, outside), "reject replacement at original name");
  require(unlink(moved) == 0 && !verify_config(fd, moved, outside), "reject deleted config");
  require(close(replacement) == 0 && close(fd) == 0, "config descriptors remain borrowed");
}

static void test_locks(const char *prefix) {
  test_config(prefix);
  int a = lock_for(prefix, "active"), b = lock_for(prefix, "active");
  require(try_lock(a, 0, prefix, "active") == 0 && try_lock(b, 0, prefix, "active") == 0,
          "independent shared locks coexist");
  require(close(b) == 0 && lock_held(prefix, "active"), "shared lock excludes writers");
  require(close(a) == 0 && !lock_held(prefix, "active"), "last close releases shared lock");
  a = lock_for(prefix, "active");
  b = lock_for(prefix, "active");
  int copy = dup(a);
  require(copy >= 0 && try_lock(copy, 1, prefix, "active") == -EINVAL, "reject inheritable descriptor");
  require(!lock_held(prefix, "active"), "rejected request leaves file free");
  require(try_lock(a, 1, prefix, "active") == 0 && close(a) == 0,
          "acquire exclusive witness on original description");
  require(try_lock(b, 0, prefix, "active") == 1 && try_lock(b, 1, prefix, "active") == 1,
          "duplicate keeps witness busy for readers and writers");
  require(close(copy) == 0 && try_lock(b, 0, prefix, "active") == 0,
          "shared witness probe succeeds after last close");
  require(close(b) == 0, "close witness probe");
  a = lock_for(prefix, "other");
  require(try_lock(a, 1, prefix, "active") == -EAGAIN && sr_fd_cloexec(a) == 1 &&
          lock_held(prefix, "other") && !lock_held(prefix, "active"),
          "reject mismatched inode and preserve caller ownership");
  require(close(a) == 0 && !lock_held(prefix, "other"), "caller releases rejected description");
  a = lock_for(prefix, "other");
  require(try_lock(a, 1, prefix, "missing") == -ENOENT && lock_held(prefix, "other") &&
          close(a) == 0 && !lock_held(prefix, "other"), "missing path leaves cleanup to caller");
  a = lock_for(prefix, "other");
  require(fchmod(a, 0644) == 0 && try_lock(a, 1, prefix, "other") == -EACCES &&
          !lock_held(prefix, "other") && close(a) == 0,
          "reject nonprivate lock file");
}

static void lock_parent(const char *exe, const char *prefix, bool swap) {
  const char *names[2] = {swap ? "lock-b" : "lock-a", swap ? "lock-a" : "lock-b"};
  for (int i = 0; i < 2; ++i) {
    int fd = lock_for(prefix, names[i]);
    require(fd == i + 3 && try_lock(fd, 1, prefix, names[i]) == 0, "parent slot and lock");
  }
  int control[2];
  require(pipe(control) == 0, "fixture stdin descriptor");
  const uint8_t byte = 255;
  write_all(control[1], &byte, 1);
  close(control[1]);
  int leak = open("/dev/null", O_RDONLY);
  require(leak >= 0 && dup2(leak, 30) == 30 && dup2(leak, 31) == 31 &&
          fcntl(31, F_SETFD, FD_CLOEXEC) == 0, "open unrelated descriptors");
  const int fds[2] = {swap ? 4 : 3, swap ? 3 : 4};
#if defined(__linux__)
  inspect_before_exec = true;
#endif
  int id = launch(exe, "locked", prefix, control[0], fds, 5000, true);
  require(id > 0, "start descriptor fixture");
  close(control[0]);
  require(fcntl(3, F_GETFD) == FD_CLOEXEC && fcntl(4, F_GETFD) == FD_CLOEXEC,
          "parent keeps CLOEXEC on borrowed lock fds");
  uint8_t meta[SR_META_SIZE];
  drive(id, meta);
  sr_proc_close(id);
  require(false, "kill the fixture parent after its child is ready");
}

int main(int argc, char **argv) {
  alarm(15);
  require(argc >= 2, "fixture mode");
  const char *mode = argv[1];
  const char *arg = argc > 2 ? argv[2] : "";
  if (!strcmp(mode, "ok")) return 0;
#if defined(__APPLE__) && defined(__aarch64__)
  if (!strcmp(mode, "inspect-pair")) {
    uint8_t result[100];
    require(argc == 4 && sr_darwin_inspect(0, (const uint8_t *)arg, strlen(arg)+1,
            (const uint8_t *)argv[3], strlen(argv[3])+1, result, sizeof result) == 1,
            "collect controlled Darwin observation");
    write_all(STDOUT_FILENO, result, sizeof result);
    return 0;
  }
#endif
  if (!strcmp(mode, "contend")) {
    int fd = open(arg, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    require(fd >= 0, "open existing lock");
    int rc = flock(fd, LOCK_SH | LOCK_NB);
    require(!rc || errno == EWOULDBLOCK, "probe exclusive lock");
    return rc ? 1 : 0;
  }
  if (!strcmp(mode, "observe-witness")) {
    struct stat st;
    require(!fstat(3, &st) && S_ISREG(st.st_mode), "observer inherits witness");
    int copy = dup(3);
    require(copy >= 0 && close(3) == 0, "duplicate witness");
    ready(arg, 0);
    await_release(arg);
    require(!close(copy), "release witness");
    return 0;
  }
  if (!strcmp(mode, "echo")) write_all(STDOUT_FILENO, (const uint8_t *)arg, strlen(arg));
  else if (!strcmp(mode, "closed-stdin") || !strcmp(mode, "short-stdin")) {
    close(STDIN_FILENO);
    if (!strcmp(mode, "closed-stdin")) pause();
  }
  else if (!strcmp(mode, "copy")) {
    uint8_t data[4096];
    ssize_t count;
    while ((count = read(STDIN_FILENO, data, sizeof(data))) > 0)
      write_all(STDOUT_FILENO, data, (size_t)count);
    require(count == 0, "fixture stdin EOF");
  } else if (!strcmp(mode, "noise")) {
    close(STDOUT_FILENO);
    write_all(STDERR_FILENO, (const uint8_t *)"x", 1);
  }
  else if (!strcmp(mode, "missing")) {
    execl("/swarmready-missing-fixture", "missing", (char *)NULL);
    return 127;
  } else if (!strcmp(mode, "emit")) emit(strtoul(arg, NULL, 10));
  else if (!strcmp(mode, "noisy")) {
    noisy_child();
    return 7;
  } else if (!strcmp(mode, "mutator-timeout")) {
    noisy_child();
    group_child(arg, "deadline");
  } else if (!strcmp(mode, "mutator-signal")) {
    raise(SIGTERM);
  } else if (!strcmp(mode, "overflow-exit")) {
    emit(70000);
    return 2;
  } else if (!strcmp(mode, "overflow-ongoing")) {
    for (;;) emit(8192);
  } else if (!strcmp(mode, "group")) {
    require(argc == 4, "fixture group arguments");
    group_child(arg, argv[3]);
  } else if (!strcmp(mode, "hold")) {
    ready(arg, 0);
    await_release(arg);
  } else if (!strcmp(mode, "locked")) lock_child(arg);
  else if (!strcmp(mode, "admission-child")) {
    require(argc == 5, "fixture admission arguments");
    admission_child(arg, argv[3], argv[4]);
  } else if (!strcmp(mode, "hook-witness")) {
    require(argc == 4, "fixture witness arguments");
    hook_with_witness(arg, argv[3]);
  }
#if defined(__linux__)
  else if (!strcmp(mode, "refuse-group-kill")) {
    require(argc >= 3, "fixture supervisor arguments");
    refuse_group_kill(argv + 2);
  }
#endif
  else if (!strcmp(mode, "locks")) test_locks(arg);
  else if (!strcmp(mode, "lock-parent")) lock_parent(argv[0], arg, argc == 4);
  else if (!strcmp(mode, "busy")) {
    require(argc == 4, "fixture lock state arguments");
    return lock_held(arg, argv[3]) ? 2 : 0;
  } else if (!strcmp(mode, "faults")) test_faults(argv[0], arg);
  else if (!strcmp(mode, "emfile")) test_emfile(argv[0]);
  else if (!strcmp(mode, "tail")) test_tail(argv[0]);
  else if (!strcmp(mode, "zombie-group")) test_zombie_group(argv[0]);
  else if (!strcmp(mode, "reap-only")) test_reap_only(argv[0], arg);
  else require(false, "unknown fixture mode");
  return 0;
}
