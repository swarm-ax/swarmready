#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <assert.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/mount.h>
#else
enum { MNT_NOWAIT = 2, MNT_LOCAL = 0x1000, MNT_RDONLY = 1, MNT_UNION = 0x20,
       MNT_IGNORE_OWNERSHIP = 0x200000, MNT_EXPORTED = 0x100, F_GETPATH = 50 };
struct statfs {
  struct { int val[2]; } f_fsid;
  unsigned f_flags;
  char f_mntonname[1024], f_mntfromname[1024], f_fstypename[16];
};
#endif

static int table(struct statfs *, int, int);
static int descriptor(int, struct stat *);
static int lookup(const char *, struct stat *);
static int volume(int, struct statfs *);
static int path_volume(const char *, struct statfs *);
static int canonical_path(int, int, char *);
#define getfsstat table
#define fstat descriptor
#define lstat lookup
#define fstatfs volume
#define statfs(...) path_volume(__VA_ARGS__)
#define fcntl canonical_path
#include "darwin-mount.c"
#undef getfsstat
#undef fstat
#undef lstat
#undef fstatfs
#undef statfs
#undef fcntl

static struct statfs records[3];
static int count, reads;
static bool live;
enum fault { NONE, SHORT, GROW, UNREADABLE, DIFFERENT, REPLACED, SAME, DEDICATED,
             ALIAS_FS, NO_PATH, PHYSICAL, RENAMED };
static enum fault fault;

static int table(struct statfs *out, int bytes, int flags) {
#ifdef __APPLE__
  if (live) return getfsstat(out, bytes, flags);
#endif
  assert(flags == MNT_NOWAIT);
  reads++;
  if (!out) return count + (fault == GROW && reads == 3);
  assert(count <= 3 && bytes > (int)sizeof records);
  memcpy(out, records, sizeof records);
  return count - (fault == SHORT);
}

static int descriptor(int fd, struct stat *st) {
#ifdef __APPLE__
  if (live) return fstat(fd, st);
#endif
  st->st_mode = S_IFDIR;
  st->st_dev = 7;
  st->st_ino = fault == SAME ? 1 : fd;
  return 0;
}

static int lookup(const char *path, struct stat *st) {
#ifdef __APPLE__
  if (live) return lstat(path, st);
#endif
  if (fault == UNREADABLE && !strcmp(path, "/System")) return -1;
  if (fault == DIFFERENT && !strcmp(path, DATA_ROOT "/admin")) return descriptor(3, st);
  if (!strncmp(path, DATA_ROOT "/", sizeof DATA_ROOT)) path += sizeof DATA_ROOT - 1;
  if (!strcmp(path, "/checkout") || !strcmp(path, "/CHECKOUT") || !strcmp(path, "/new"))
    return descriptor(fault == REPLACED ? 3 : 1, st);
  return descriptor(!strcmp(path, "/admin") ? 2 : 3, st);
}

static int volume(int fd, struct statfs *fs) {
#ifdef __APPLE__
  if (live) return fstatfs(fd, fs);
#endif
  *fs = records[1];
  if (fault == DEDICATED && fd == 2) fs->f_fsid.val[1]++;
  return 0;
}

static int path_volume(const char *path, struct statfs *fs) {
#ifdef __APPLE__
  if (live) return statfs(path, fs);
#endif
  *fs = records[1];
  if (fault == ALIAS_FS && !strcmp(path, DATA_ROOT "/checkout")) fs->f_fsid.val[1]++;
  return 0;
}

static int canonical_path(int fd, int cmd, char *out) {
#ifdef __APPLE__
  if (live) return fcntl(fd, cmd, out);
#endif
  assert(cmd == F_GETPATH);
  if (fault == NO_PATH) return -1;
  strcpy(out, fd == 2 ? "/admin" : fault == PHYSICAL ? DATA_ROOT "/checkout" :
              fault == RENAMED ? "/new" : "/checkout");
  return 0;
}

static struct mount_sample before, after;
static uint64_t deadline;

static enum mount_result sample(enum fault mode) {
  fault = mode;
  reads = 0;
  return sample_mounts(&after, (struct anchor){1, "/checkout"},
                       (struct anchor){2, "/admin"}, deadline);
}

int main(void) {
  alarm(5);
  assert(sample(NONE) == MOUNT_EXPIRED && !reads);
  struct timespec now;
  assert(!clock_gettime(CLOCK_MONOTONIC, &now));
  deadline = (uint64_t)now.tv_sec * 1000000000 + now.tv_nsec + 3000000000;
  count = 2;
  for (int i = 0; i < 3; i++) {
    records[i].f_fsid.val[0] = i + 1;
    records[i].f_flags = MNT_LOCAL;
    strcpy(records[i].f_fstypename, "apfs");
    strcpy(records[i].f_mntfromname, i == 0 ? "com.apple.os.update-ABC@/dev/disk3s1" :
           i == 1 ? "/dev/disk3s5" : "/dev/disk3s2");
    strcpy(records[i].f_mntonname, i == 0 ? "/" : i == 1 ? DATA_ROOT : "/other");
  }
  assert(sample(NONE) == MOUNT_SAMPLE);
  before = after;
  assert(active_path("/checkout", true, &before));
  assert(active_path("/admin/index", false, &before));
  assert(active_path(DATA_ROOT "/checkout/file", false, &before));
  assert(active_path(DATA_ROOT "/admin", true, &before));
  assert(!active_path("/checkout-other/file", false, &before));
  assert(!active_path(DATA_ROOT "/administrator", true, &before));
  assert(sample(PHYSICAL) == MOUNT_SAMPLE && compare_mounts(&before, &after) == MOUNT_SAMPLE);
  assert(sample(RENAMED) == MOUNT_SAMPLE && compare_mounts(&before, &after) == MOUNT_CHANGED);
  enum fault failed[] = {SHORT, GROW, UNREADABLE, DIFFERENT, REPLACED, SAME, ALIAS_FS, NO_PATH};
  for (unsigned i = 0; i < sizeof failed / sizeof *failed; i++) {
    assert(sample(failed[i]) == MOUNT_UNKNOWN);
    assert(compare_mounts(&before, &after) == MOUNT_UNKNOWN);
  }
  assert(sample(DEDICATED) == MOUNT_UNSUPPORTED);
  assert(compare_mounts(&before, &before) == MOUNT_UNKNOWN);
  assert(trusted_data(&records[1]) && !trusted_data(&records[2]));
  unsigned flags[] = {MNT_LOCAL | MNT_IGNORE_OWNERSHIP, 0, MNT_LOCAL | MNT_RDONLY, MNT_LOCAL | MNT_UNION, MNT_LOCAL | MNT_EXPORTED};
  for (unsigned i = 0; i < sizeof flags / sizeof *flags; i++) {
    records[1].f_flags = flags[i];
    assert(!trusted_data(&records[1]));
    assert(sample(NONE) == MOUNT_UNSUPPORTED);
  }
  records[1].f_flags = MNT_LOCAL;
  strcpy(records[1].f_fstypename, "hfs");
  assert(sample(NONE) == MOUNT_UNSUPPORTED);
  strcpy(records[1].f_fstypename, "apfs");
  records[1].f_fsid.val[1]++;
  assert(sample(NONE) == MOUNT_SAMPLE && compare_mounts(&before, &after) == MOUNT_CHANGED);
  records[1].f_fsid.val[1]--;
  count = MOUNT_LIMIT + 1;
  assert(sample(NONE) == MOUNT_LIMITED && reads == 1);
  count = 1;
  assert(sample(NONE) == MOUNT_UNKNOWN);
  count = 3;
  assert(sample(NONE) == MOUNT_SAMPLE && compare_mounts(&before, &after) == MOUNT_CHANGED);
  struct statfs original = records[2];
  records[2].f_flags |= MNT_UNION;
  assert(sample(NONE) == MOUNT_UNSUPPORTED);
  records[2] = original;
  const char *sources[] = {"/checkout", DATA_ROOT "/admin/sub", "/CHECKOUT/sub", "/",
                           "/Applications/Other.app", "opaque", "/dev/disk3s5"};
  const char *types[] = {"nullfs", "macfuse", "unknown"};
  for (unsigned i = 0; i < sizeof types / sizeof *types; i++) {
    strcpy(records[2].f_fstypename, types[i]);
    for (unsigned j = 0; j < sizeof sources / sizeof *sources; j++) {
      strcpy(records[2].f_mntfromname, sources[j]);
      assert(sample(NONE) == MOUNT_UNSUPPORTED);
    }
  }
  records[2] = original;
  strcpy(records[2].f_mntfromname, "/dev/disk3s2/checkout");
  assert(sample(NONE) == MOUNT_UNSUPPORTED);
  strcpy(records[2].f_fstypename, "devfs");
  strcpy(records[2].f_mntonname, "/dev");
  strcpy(records[2].f_mntfromname, "devfs");
  assert(sample(NONE) == MOUNT_SAMPLE);
  strcpy(records[2].f_fstypename, "autofs");
  strcpy(records[2].f_mntonname, DATA_ROOT "/home");
  strcpy(records[2].f_mntfromname, "map auto_home");
  assert(sample(NONE) == MOUNT_SAMPLE);
  records[2] = original;
  records[2].f_fsid = records[1].f_fsid;
  assert(sample(NONE) == MOUNT_UNKNOWN);
  records[2].f_fsid.val[0] = 3;
  const char *points[] = {"/checkout", DATA_ROOT "/admin", "/CHECKOUT/sub",
                          DATA_ROOT "/checkout/a/b", "/admin/sub"};
  for (unsigned i = 0; i < sizeof points / sizeof *points; i++) {
    strcpy(records[2].f_mntonname, points[i]);
    assert(sample(NONE) == MOUNT_NESTED);
  }
  strcpy(records[2].f_mntonname, "/checkout-other/sub");
  assert(sample(NONE) == MOUNT_SAMPLE);
  unsigned budget = 0;
  assert(ancestors("/other/path", &after, &budget, deadline) == MOUNT_LIMITED);
  const char *bad[] = {"/", "relative", "/a/../b", "/a//b", "/a/."};
  for (unsigned i = 0; i < sizeof bad / sizeof *bad; i++) {
    strcpy(records[2].f_mntonname, bad[i]);
    assert(sample(NONE) == MOUNT_UNKNOWN);
  }
  memset(records[2].f_mntonname, 'x', PATH_CAP);
  records[2].f_mntonname[0] = '/';
  assert(sample(NONE) == MOUNT_UNKNOWN);
#ifdef __APPLE__
  live = true;
  assert(!mkdir("checkout", 0700) && !mkdir("admin", 0700));
  char target[PATH_CAP], admin[PATH_CAP];
  assert(realpath("checkout", target) && realpath("admin", admin));
  struct anchor a = {open(target, O_RDONLY | O_DIRECTORY | O_CLOEXEC), target};
  struct anchor b = {open(admin, O_RDONLY | O_DIRECTORY | O_CLOEXEC), admin};
  struct statfs fs;
  assert(a.fd >= 0 && b.fd >= 0 && !fstatfs(a.fd, &fs) && !strcmp(fs.f_fstypename, "apfs"));
  assert(sample_mounts(&before, a, b, deadline) == MOUNT_SAMPLE);
  int alias = open(before.checkout.physical, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  struct anchor other = {alias, before.checkout.physical};
  assert(alias >= 0 && sample_mounts(&after, other, b, deadline) == MOUNT_SAMPLE);
  assert(compare_mounts(&before, &after) == MOUNT_SAMPLE);
  struct anchor dev = {open("/dev", O_RDONLY | O_DIRECTORY | O_CLOEXEC), "/dev"};
  assert(dev.fd >= 0 && sample_mounts(&after, dev, b, deadline) == MOUNT_UNSUPPORTED);
  assert(!close(dev.fd));
  assert(!symlink("checkout", "link"));
  char link_path[PATH_CAP];
  assert(getcwd(link_path, sizeof link_path) && strlen(link_path) + 6 <= sizeof link_path);
  strcat(link_path, "/link");
  assert(sample_mounts(&after, (struct anchor){a.fd, link_path}, b, deadline) == MOUNT_UNKNOWN);
  assert(sample_mounts(&after, a, a, deadline) == MOUNT_UNKNOWN);
  assert(sample_mounts(&after, (struct anchor){-1, target}, b, deadline) == MOUNT_UNKNOWN);
  assert(!rename("admin", "moved") && !mkdir("admin", 0700));
  assert(sample_mounts(&after, a, b, deadline) == MOUNT_UNKNOWN);
  assert(!close(alias) && !close(a.fd) && !close(b.fd));
#else
  assert(!live);
#endif
  return 0;
}
