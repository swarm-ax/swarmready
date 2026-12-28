// Read-only helper for ordinary directories on the startup Data volume.
// Keep the descriptors open across both samples. A supervisor must still
// interrupt blocked filesystem calls. Never serialize these private paths.
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#ifdef __APPLE__
#include <fcntl.h>
#include <sys/param.h>
#include <sys/mount.h>
#endif

#define DATA_ROOT "/System/Volumes/Data"
enum { MOUNT_LIMIT = 256, PREFIX_LIMIT = 4096, PATH_CAP = 1024 };
enum mount_result { MOUNT_UNKNOWN, MOUNT_SAMPLE, MOUNT_CHANGED, MOUNT_NESTED,
                    MOUNT_UNSUPPORTED, MOUNT_LIMITED, MOUNT_EXPIRED };

struct anchor {
  int fd;
  const char *path;
};
struct directory {
  dev_t device;
  ino_t inode;
  char logical[PATH_CAP], physical[PATH_CAP];
};
struct mount_sample {
  struct statfs mounts[MOUNT_LIMIT + 1];
  int count;
  bool verified;
  struct directory checkout, admin;
};

#ifdef __APPLE__
_Static_assert(PATH_CAP == MAXPATHLEN, "F_GETPATH buffer size");
_Static_assert(sizeof(((struct statfs *)0)->f_mntonname) == PATH_CAP, "mount path size");
_Static_assert(sizeof(((struct mount_sample *)0)->mounts) <= INT_MAX, "getfsstat byte count");
#endif

static bool mount_expired(uint64_t deadline) {
  struct timespec t;
  return clock_gettime(CLOCK_MONOTONIC, &t) ||
         (uint64_t)t.tv_sec * 1000000000 + t.tv_nsec >= deadline;
}

static bool absolute(const char *path) {
  if (!path || *path != '/' || strnlen(path, PATH_CAP) >= PATH_CAP - 1) return false;
  if (!path[1]) return true;
  for (const char *p = path; p; p = strchr(p + 1, '/')) {
    if (!p[1] || p[1] == '/' || !strcmp(p, "/.") || !strcmp(p, "/..") ||
        !strncmp(p, "/./", 3) || !strncmp(p, "/../", 4)) return false;
  }
  return true;
}

static bool valid_mount(const struct statfs *m) {
  return absolute(m->f_mntonname) && m->f_fstypename[0] && m->f_mntfromname[0] &&
         memchr(m->f_fstypename, 0, sizeof m->f_fstypename - 1) &&
         memchr(m->f_mntfromname, 0, sizeof m->f_mntfromname - 1) &&
         (m->f_fsid.val[0] || m->f_fsid.val[1]);
}

static bool same_id(const struct statfs *a, const struct statfs *b) {
  return !memcmp(&a->f_fsid, &b->f_fsid, sizeof a->f_fsid);
}

// Exclude fluctuating free-space and I/O counters.
static bool same_mount(const struct statfs *a, const struct statfs *b) {
  return same_id(a, b) && a->f_flags == b->f_flags &&
         !strcmp(a->f_fstypename, b->f_fstypename) &&
         !strcmp(a->f_mntonname, b->f_mntonname) &&
         !strcmp(a->f_mntfromname, b->f_mntfromname);
}

static bool identifies(const struct stat *st, const struct directory *d) {
  return S_ISDIR(st->st_mode) && st->st_dev == d->device && st->st_ino == d->inode;
}

static enum mount_result verify_directory(struct anchor a, struct directory *d,
                                          const struct statfs *data) {
  struct stat st;
  struct statfs fs;
  char canonical[PATH_CAP] = {0};
  if (!absolute(a.path) || fstat(a.fd, &st) || !S_ISDIR(st.st_mode) || !st.st_ino ||
      fstatfs(a.fd, &fs) || !valid_mount(&fs) ||
      fcntl(a.fd, F_GETPATH, canonical) || !absolute(canonical)) return MOUNT_UNKNOWN;
  if (!same_mount(&fs, data)) return MOUNT_UNSUPPORTED;
  d->device = st.st_dev;
  d->inode = st.st_ino;
  const size_t prefix = sizeof DATA_ROOT - 1;
  const char *logical = canonical;
  if (!strcmp(canonical, DATA_ROOT) || !strcmp(canonical, "/")) return MOUNT_UNSUPPORTED;
  if (!strncmp(canonical, DATA_ROOT "/", prefix + 1)) logical += prefix;
  if (prefix + strlen(logical) >= PATH_CAP - 1) return MOUNT_LIMITED;
  strcpy(d->logical, logical);
  strcpy(d->physical, DATA_ROOT);
  strcat(d->physical, logical);
  // Never infer alias equivalence from a textual prefix. Re-resolve the
  // supplied name and both firmlink views against the borrowed descriptor.
  const char *paths[] = {a.path, d->logical, d->physical};
  for (int i = 0; i < 3; i++) {
    if (lstat(paths[i], &st) || !identifies(&st, d) || statfs(paths[i], &fs) ||
        !valid_mount(&fs) || !same_mount(&fs, data)) return MOUNT_UNKNOWN;
  }
  return MOUNT_SAMPLE;
}

// Check proper ancestors by identity, including case and normalization
// aliases. Do not descend into mounted filesystems to inspect their contents.
static enum mount_result ancestors(const char *point, const struct mount_sample *s,
                                   unsigned *remaining, uint64_t deadline) {
  if (!strcmp(point, s->checkout.logical) || !strcmp(point, s->checkout.physical) ||
      !strcmp(point, s->admin.logical) || !strcmp(point, s->admin.physical))
    return MOUNT_NESTED;
  char path[PATH_CAP];
  strcpy(path, point);
  for (char *p = strchr(path + 1, '/'); p; p = strchr(p + 1, '/')) {
    if (!*remaining) return MOUNT_LIMITED;
    --*remaining;
    if (mount_expired(deadline)) return MOUNT_EXPIRED;
    *p = 0;
    struct stat st;
    if (lstat(path, &st) || !S_ISDIR(st.st_mode)) return MOUNT_UNKNOWN;
    if (identifies(&st, &s->checkout) || identifies(&st, &s->admin)) return MOUNT_NESTED;
    *p = '/';
  }
  return MOUNT_SAMPLE;
}

static bool same_directory(const struct directory *a, const struct directory *b) {
  return a->device == b->device && a->inode == b->inode && !strcmp(a->logical, b->logical);
}

// Accept ordinary disk-backed APFS records, including the sealed startup
// snapshot. A source label is not proof of disjointness for a stacked FS:
// XNU nullfs saves the mount-time path but retains a lower vnode, which
// can move. Even a currently unrelated path cannot verify that reference.
static bool known_origin(const struct statfs *m) {
  if (m->f_flags & MNT_UNION) return false;
  const char *source = m->f_mntfromname;
  if (!strcmp(m->f_fstypename, "devfs"))
    return !strcmp(source, "devfs") && !strcmp(m->f_mntonname, "/dev");
  if (!strcmp(m->f_fstypename, "autofs"))
    return !strcmp(source, "map auto_home") &&
           (!strcmp(m->f_mntonname, DATA_ROOT "/home") || !strcmp(m->f_mntonname, "/home"));
  if (strcmp(m->f_fstypename, "apfs")) return false;
  if (!strcmp(m->f_mntonname, "/") && !strncmp(source, "com.apple.os.update-", 20)) {
    source = strchr(source, '@');
    if (!source) return false;
    source++;
  }
  if (strncmp(source, "/dev/disk", 9)) return false;
  source += 9;
  for (;;) {
    size_t digits = strspn(source, "0123456789");
    if (!digits) return false;
    source += digits;
    if (!*source) return true;
    if (*source++ != 's') return false;
  }
}

// Admission and checkout anchors share the startup Data volume contract.
// Ignore-ownership volumes can synthesize a caller-owned uid on stat.
static bool trusted_data(const struct statfs *fs) {
  return valid_mount(fs) && known_origin(fs) && !strcmp(fs->f_mntonname, DATA_ROOT) &&
         !strcmp(fs->f_fstypename, "apfs") && (fs->f_flags & MNT_LOCAL) &&
         !(fs->f_flags & (MNT_RDONLY | MNT_EXPORTED | MNT_UNION | MNT_IGNORE_OWNERSHIP));
}

static enum mount_result sample_table(struct mount_sample *s, uint64_t deadline) {
  if (!s) return MOUNT_UNKNOWN;
  s->verified = false;
  if (mount_expired(deadline)) return MOUNT_EXPIRED;
  int n = getfsstat(NULL, 0, MNT_NOWAIT);
  if (n <= 0) return MOUNT_UNKNOWN;
  if (n > MOUNT_LIMIT) return MOUNT_LIMITED;
  s->count = getfsstat(s->mounts, sizeof s->mounts, MNT_NOWAIT);
  if (s->count != n || getfsstat(NULL, 0, MNT_NOWAIT) != n) return MOUNT_UNKNOWN;
  const struct statfs *data = NULL;
  bool root = false;
  for (int i = 0; i < n; i++) {
    const struct statfs *m = &s->mounts[i];
    if (!valid_mount(m)) return MOUNT_UNKNOWN;
    if (!known_origin(m)) return MOUNT_UNSUPPORTED;
    for (int j = 0; j < i; j++)
      if (same_id(m, &s->mounts[j]) ||
          !strcmp(m->f_mntonname, s->mounts[j].f_mntonname)) return MOUNT_UNKNOWN;
    if (!strcmp(m->f_mntonname, "/")) root = true;
    if (!strcmp(m->f_mntonname, DATA_ROOT)) data = m;
  }
  if (!root || !data) return MOUNT_UNKNOWN;
  if (!trusted_data(data)) return MOUNT_UNSUPPORTED;
  return MOUNT_SAMPLE;
}

static enum mount_result sample_mounts(struct mount_sample *s, struct anchor target,
                                       struct anchor admin, uint64_t deadline) {
  enum mount_result result = sample_table(s, deadline);
  if (result != MOUNT_SAMPLE) return result;
  const struct statfs *data = NULL;
  for (int i = 0; i < s->count; i++)
    if (!strcmp(s->mounts[i].f_mntonname, DATA_ROOT)) data = &s->mounts[i];
  if (!data) return MOUNT_UNKNOWN;
  result = verify_directory(target, &s->checkout, data);
  if (result != MOUNT_SAMPLE) return result;
  result = verify_directory(admin, &s->admin, data);
  if (result != MOUNT_SAMPLE) return result;
  if (s->checkout.device != s->admin.device || s->checkout.inode == s->admin.inode)
    return MOUNT_UNKNOWN;
  unsigned remaining = PREFIX_LIMIT;
  for (int i = 0; i < s->count; i++) {
    result = ancestors(s->mounts[i].f_mntonname, s, &remaining, deadline);
    if (result != MOUNT_SAMPLE) return result;
  }
  if (mount_expired(deadline)) return MOUNT_EXPIRED;
  s->verified = true;
  return MOUNT_SAMPLE;
}

// Only compare successful samples. Any other result requires Keep.
// Conservative even for unrelated changes or reordered records.
static enum mount_result compare_mounts(const struct mount_sample *a,
                                        const struct mount_sample *b) {
  if (!a || !b || a == b || !a->verified || !b->verified) return MOUNT_UNKNOWN;
  if (a->count != b->count || !same_directory(&a->checkout, &b->checkout) ||
      !same_directory(&a->admin, &b->admin)) return MOUNT_CHANGED;
  for (int i = 0; i < a->count; i++)
    if (!same_mount(&a->mounts[i], &b->mounts[i])) return MOUNT_CHANGED;
  return MOUNT_SAMPLE;
}

static bool below(const char *path, const char *root) {
  size_t n = strlen(root);
  return !strncmp(path, root, n) && (!path[n] || path[n] == '/');
}

static bool active_path(const char *path, bool cwd, void *context) {
  (void)cwd;
  const struct mount_sample *s = context;
  return below(path, s->checkout.logical) || below(path, s->checkout.physical) ||
         below(path, s->admin.logical) || below(path, s->admin.physical);
}
