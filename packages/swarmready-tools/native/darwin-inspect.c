// Linked into the supervisor. Only the disposable observer child samples
// mounts and processes. Return fixed-width aggregate counters, never paths.
#if defined(__APPLE__) && defined(__aarch64__)
#include "darwin-mount.c"
#include "darwin-process.c"

static bool contains_node(const char *path, const struct stat *node) {
  char copy[PATH_MAX];
  strcpy(copy, path);
  for (;;) {
    struct stat st;
    if (lstat(copy, &st) || !S_ISDIR(st.st_mode) || same_node(&st, node)) return true;
    if (!strcmp(copy, "/")) return false;
    char *slash = strrchr(copy, '/');
    if (!slash) return true;
    slash[slash == copy ? 1 : 0] = 0;
  }
}

static bool lock_directory(int fd, const char *name, const char *excluded, char path[PATH_MAX]) {
  struct stat st, listed, other;
  char root[PATH_MAX];
  struct statfs fs;
  if (sr_fd_cloexec(fd) != 1 || fstat(fd, &st) || !S_ISDIR(st.st_mode) ||
      st.st_uid != geteuid() || (st.st_mode & 0777) != 0700 ||
      fstatfs(fd, &fs) || !valid_mount(&fs) || !known_origin(&fs) ||
      strcmp(fs.f_fstypename, "apfs") || !(fs.f_flags & MNT_LOCAL) ||
      (fs.f_flags & (MNT_RDONLY | MNT_EXPORTED | MNT_UNION)) ||
      !config_path(fd, path) || !absolute(path) || lstat(path, &listed) ||
      !same_node(&st, &listed) || stat("/tmp", &other) || contains_node(path, &other))
    return false;
  if (*excluded && (!realpath(excluded, root) || stat(root, &other) ||
      !S_ISDIR(other.st_mode) || contains_node(path, &other) || contains_node(root, &st)))
    return false;
  return !lstat(name, &listed) && same_node(&st, &listed) && listed.st_mode == st.st_mode &&
         listed.st_uid == st.st_uid;
}

static int inspect_pair(const char *target, const char *admin, uint8_t *out) {
  struct timespec t;
  if (clock_gettime(CLOCK_MONOTONIC, &t)) return 0;
  uint64_t deadline = (uint64_t)t.tv_sec * 1000000000 + t.tv_nsec + 2000000000;
  struct mount_sample *samples = calloc(2, sizeof *samples);
  if (!samples) return 0;
  int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  struct anchor a = {open(target, flags), target}, b = {open(admin, flags), admin};
  enum mount_result m = sample_mounts(samples, a, b, deadline);
  struct evidence e = {.status = READ_FAILED};
  if (m == MOUNT_SAMPLE) {
    e = observe_anchored(deadline, active_path, samples, a.fd, b.fd);
    m = sample_mounts(samples + 1, a, b, deadline);
    if (m == MOUNT_SAMPLE) m = compare_mounts(samples, samples + 1);
  }
  close_fd(&a.fd);
  close_fd(&b.fd);
  free(samples);
  uint32_t fields[] = {m, e.status, e.same_uid, e.other_uid, e.denied_identity, e.exited,
                       e.denied_path, e.cwd, e.vnode};
  memcpy(out, fields, sizeof fields);
  return 1;
}
#endif

int32_t sr_darwin_arm64(void) {
#if defined(__APPLE__) && defined(__aarch64__)
  return 1;
#else
  return 0;
#endif
}

int32_t sr_darwin_directory(int32_t fd, const uint8_t *name, size_t n,
                            const uint8_t *root, size_t r, uint8_t *out, size_t length) {
#if defined(__APPLE__) && defined(__aarch64__)
  char path[PATH_MAX];
  if (fd < 3 || !name || n < 2 || *name != '/' || memchr(name, 0, n) != name+n-1 ||
      !root || !r || (r > 1 && *root != '/') || memchr(root, 0, r) != root+r-1 ||
      !out || length != PATH_MAX ||
      !lock_directory(fd, (const char *)name, (const char *)root, path)) return 0;
  size_t size = strlen(path);
  memcpy(out, path, size);
  return (int32_t)size;
#else
  (void)fd; (void)name; (void)n; (void)root; (void)r; (void)out; (void)length;
  return 0;
#endif
}

int32_t sr_darwin_inspect(const uint8_t *target, size_t n, const uint8_t *admin, size_t r,
                          uint8_t *out, size_t length) {
#if defined(__APPLE__) && defined(__aarch64__)
  if (!target || !n || memchr(target, 0, n) != target+n-1 || !absolute((const char *)target) ||
      !admin || !r || memchr(admin, 0, r) != admin+r-1 || !absolute((const char *)admin) ||
      !out || length != 36) return 0;
  return inspect_pair((const char *)target, (const char *)admin, out);
#else
  (void)target; (void)n; (void)admin; (void)r; (void)out; (void)length;
  return 0;
#endif
}
