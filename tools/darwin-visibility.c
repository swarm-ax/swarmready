// Draft-only macOS 15 measurement. Never emit process identifiers or paths.
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/proc.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { LIMIT = 16384, MOUNTS = 512, ERRORS = 256 };
enum flavor { PIDS, ID, DIRS, FDS, VNODE, REGION, FLAVORS };
static const char *names[] = {"pid-list", "identity", "cwd-root", "fd-list", "fd-path", "region"};
static int ok[FLAVORS], errors[FLAVORS][ERRORS], short_reads[FLAVORS];
static pid_t initial[LIMIT], final[LIMIT];
static struct proc_fdinfo fds[LIMIT];
static struct statfs before[MOUNTS], after[MOUNTS];
static struct stat checkout, mapped;
static int cwd_missing, root_present, fd_missing, maps, map_missing, ends, caps;
static bool self_cwd, self_fd, self_map;

static bool result(enum flavor f, int bytes, int size) {
    if (bytes <= 0) {
        errors[f][errno >= 0 && errno < ERRORS ? errno : ERRORS - 1]++;
        return false;
    }
    if (bytes % size || (f != PIDS && f != FDS && bytes != size)) {
        short_reads[f]++;
        return false;
    }
    ok[f]++;
    return true;
}

static int list(pid_t *out) {
    errno = 0;
    int n = proc_listpids(PROC_ALL_PIDS, 0, out, sizeof initial);
    if (!result(PIDS, n, sizeof(pid_t))) return -1;
    if (n >= (int)sizeof initial) { caps++; return -1; }
    return n / sizeof(pid_t);
}

static bool identity(pid_t pid, struct proc_bsdinfo *b) {
    errno = 0;
    int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, b, sizeof *b);
    return result(ID, n, sizeof *b) && b->pbi_pid == (uint32_t)pid;
}

static bool matches(const struct vnode_info_path *v, const struct stat *s) {
    return v->vip_vi.vi_stat.vst_ino == s->st_ino &&
           v->vip_vi.vi_stat.vst_dev == (uint32_t)s->st_dev && v->vip_path[0];
}

static bool inspect(pid_t pid) {
    bool complete = true;
    struct proc_vnodepathinfo dirs = {0};
    errno = 0;
    int n = proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &dirs, sizeof dirs);
    if (!result(DIRS, n, sizeof dirs)) complete = false;
    else {
        if (!dirs.pvi_cdir.vip_path[0]) { cwd_missing++; complete = false; }
        if (dirs.pvi_rdir.vip_path[0]) root_present++;
        else if (dirs.pvi_rdir.vip_vi.vi_type) complete = false;
        if (pid == getpid()) self_cwd = matches(&dirs.pvi_cdir, &checkout);
    }
    errno = 0;
    n = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, sizeof fds);
    if (!result(FDS, n, sizeof *fds)) complete = false;
    else if (n >= (int)sizeof fds) { caps++; complete = false; }
    else for (size_t i = 0; i < n / sizeof *fds; i++) {
        if (fds[i].proc_fdtype != PROX_FDTYPE_VNODE) continue;
        struct vnode_fdinfowithpath v = {0};
        errno = 0;
        int len = proc_pidfdinfo(pid, fds[i].proc_fd, PROC_PIDFDVNODEPATHINFO, &v, sizeof v);
        if (!result(VNODE, len, sizeof v)) complete = false;
        else if (!v.pvip.vip_path[0]) { fd_missing++; complete = false; }
        else if (pid == getpid() && matches(&v.pvip, &checkout)) self_fd = true;
    }

    uint64_t addr = 0;
    for (int i = 0; i < LIMIT; i++) {
        struct proc_regionwithpathinfo r = {0};
        errno = 0;
        n = proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, addr, &r, sizeof r);
        int err = errno;
        if (!result(REGION, n, sizeof r)) {
            // Record candidate end separately. It does not prove full coverage.
            if (addr && err == EINVAL) { ends++; return complete; }
            return false;
        }
        if (r.prp_vip.vip_path[0]) maps++;
        else if (r.prp_vip.vip_vi.vi_type) { map_missing++; complete = false; }
        if (pid == getpid() && matches(&r.prp_vip, &mapped)) self_map = true;
        uint64_t next = r.prp_prinfo.pri_address + r.prp_prinfo.pri_size;
        if (next <= addr || next < r.prp_prinfo.pri_address) break;
        addr = next;
    }
    caps++;
    return false;
}

static int snapshot(struct statfs *out) {
    int count = getfsstat(NULL, 0, MNT_NOWAIT);
    int n = getfsstat(out, sizeof before, MNT_NOWAIT);
    printf("mounts expected=%d read=%d errno=%d\n", count, n, n < 0 ? errno : 0);
    return n > 0 && n == count && n < MOUNTS ? n : -1;
}

static bool samefs(const struct statfs *a, const struct statfs *b) {
    return !memcmp(&a->f_fsid, &b->f_fsid, sizeof a->f_fsid) &&
           !strcmp(a->f_mntonname, b->f_mntonname) &&
           !strcmp(a->f_mntfromname, b->f_mntfromname) && a->f_flags == b->f_flags;
}

int main(void) {
    setbuf(stdout, NULL);
    alarm(45);
    uint64_t start = clock_gettime_nsec_np(CLOCK_MONOTONIC);
    printf("privileged=%d limit=%d mount_limit=%d deadline_s=45\n", geteuid() == 0, LIMIT, MOUNTS);
    int m = snapshot(before);
    char path[1024], alternate[1024], a[1024], b[1024];
    struct stat alias;
    struct statfs x, y;
    int dir = open(".", O_RDONLY | O_DIRECTORY);
    if (dir < 0 || fstat(dir, &checkout) || !getcwd(path, sizeof path)) return 2;
    int len = snprintf(alternate, sizeof alternate, "/System/Volumes/Data%s", path);
    int other = len > 0 && len < (int)sizeof alternate ? open(alternate, O_RDONLY | O_DIRECTORY) : -1;
    bool views = other >= 0 && !fstat(other, &alias) && !fstatfs(dir, &x) && !fstatfs(other, &y)
        && !fcntl(dir, F_GETPATH, a) && !fcntl(other, F_GETPATH, b);
    int view_error = views ? 0 : errno;
    int found = 0;
    if (views) for (int i = 0; i < m; i++) found += samefs(&x, &before[i]);
    printf("views=%d errno=%d same_inode_dev=%d same_fs=%d same_getpath=%d apfs=%d mount_matches=%d\n",
        views, view_error, views && checkout.st_dev == alias.st_dev && checkout.st_ino == alias.st_ino,
        views && samefs(&x, &y), views && !strcmp(a, b), views && !strcmp(x.f_fstypename, "apfs"), found);
    int file = open("tools/darwin-visibility.c", O_RDONLY | O_NOFOLLOW);
    if (file < 0 || fstat(file, &mapped) || mmap(NULL, 1, PROT_READ, MAP_PRIVATE, file, 0) == MAP_FAILED) return 3;
    close(file);

    int total = list(initial), inactive = 0, unknown = 0, stable = 0, kernel = 0, exited = 0, added = 0;
    bool uncertain[LIMIT] = {0};
    for (int i = 0; i < total; i++) {
        pid_t pid = initial[i];
        if (pid <= 0) { kernel++; continue; }
        struct proc_bsdinfo first, last;
        bool known = identity(pid, &first);
        if (known && first.pbi_status == SZOMB) { inactive++; continue; }
        bool visible = inspect(pid);
        bool verified = identity(pid, &last);
        uncertain[i] = !known || !verified || !visible ||
            first.pbi_start_tvsec != last.pbi_start_tvsec || first.pbi_start_tvusec != last.pbi_start_tvusec;
    }
    int end = list(final);
    for (int i = 0; i < total; i++) {
        if (!uncertain[i]) continue;
        bool present = false;
        for (int j = 0; j < end; j++) present |= initial[i] == final[j];
        if (end >= 0 && !present) exited++;
        else unknown++;
    }
    for (int i = 0; i < end; i++) {
        bool present = false;
        for (int j = 0; j < total; j++) present |= final[i] == initial[j];
        if (!present) added++;
    }
    int k = snapshot(after);
    stable = k == m && m > 0;
    for (int i = 0; stable && i < k; i++) stable = samefs(&before[i], &after[i]);
    for (int f = 0; f < FLAVORS; f++) {
        printf("%s ok=%d short=%d", names[f], ok[f], short_reads[f]);
        for (int e = 0; e < ERRORS; e++) if (errors[f][e]) printf(" errno_%d=%d", e, errors[f][e]);
        puts("");
    }
    printf("initial=%d final=%d nonpositive=%d inactive_zombie=%d uncertain_exited=%d unknown_remaining=%d new=%d caps_or_stalls=%d\n",
        total, end, kernel, inactive, exited, unknown, added, caps);
    printf("missing_cwd=%d explicit_root=%d missing_fd_path=%d mapped_paths=%d missing_map_path=%d candidate_region_ends=%d\n",
        cwd_missing, root_present, fd_missing, maps, map_missing, ends);
    printf("control_cwd=%d control_fd=%d control_closed_fd_map=%d stable_mounts=%d elapsed_ms=%.2f\n",
        self_cwd, self_fd, self_map, stable, (clock_gettime_nsec_np(CLOCK_MONOTONIC) - start) / 1e6);
    return total <= 0 || end <= 0;
}
