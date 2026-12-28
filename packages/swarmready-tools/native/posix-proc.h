#ifndef SWARMREADY_POSIX_PROC_H
#define SWARMREADY_POSIX_PROC_H

#include <stddef.h>
#include <stdint.h>

// All integers in the FFI buffers are little-endian, independent of alignment.
// The start frame is nine u32s: mode, flags, stdin fd (-1 if absent), stdout
// limit, stderr tail limit, timeout in ms, fd count, argc and envc. Next come
// the source fd numbers, then cwd, executable, argv and envp as strings. Each
// string is a u32 byte count (including the trailing NUL) followed by its bytes.
// When SR_WITNESS_FILE is set, the witness path follows cwd and executable.
enum { SR_OBSERVER, SR_MUTATOR };
enum {
  SR_STRICT = 1, SR_INPUT = 2, SR_STDIN_FD = 4,
  SR_UMASK_077 = 8, SR_STDERR_NULL = 16, SR_OVERFLOW_GRACE = 32, SR_WITNESS_FILE = 64,
};
enum { SR_RUNNING, SR_DONE, SR_FAILED };
// A mutator must verify group liveness before releasing locks.
enum { SR_TIMEOUT = 1, SR_REAPED = 2, SR_SIGNAL_FAILED = 4, SR_OVERFLOW_RESULT = 8 };

// step metadata: state, flags, exit code (-1 if unavailable), signal, errno,
// stdout size, stderr size, and whether this step made progress.
enum { SR_META_SIZE = 32 };
int32_t sr_proc_start(const uint8_t *, size_t, const uint8_t *, size_t);
int32_t sr_proc_pid(int32_t);
int32_t sr_proc_step(int32_t, uint8_t *, size_t);
int32_t sr_proc_read_stdout(int32_t, uint8_t *, size_t, uint32_t);
int32_t sr_proc_read_stderr(int32_t, uint8_t *, size_t, uint32_t);
int32_t sr_proc_cancel(int32_t);
int32_t sr_proc_reap_only(int32_t);
void sr_proc_close(int32_t);
int32_t sr_proc_reap(void);
void sr_proc_kill_all(void);
// Return 1 only for a verified owner config outside the named directory.
// An empty directory argument requests just the descriptor and name checks.
int32_t sr_config_outside(int32_t, const uint8_t *, size_t, const uint8_t *, size_t);
int32_t sr_fd_cloexec(int32_t);
// Borrow a fresh CLOEXEC description. Return 0 for acquired, 1 for busy,
// or negative errno. Close on any failure: verification can fail after flock.
// Never LOCK_UN a description shared with a protected child.
int32_t sr_lock_fd(int32_t fd, int32_t exclusive, const uint8_t *path, size_t length);
int32_t sr_process_group(int32_t);

int32_t sr_darwin_arm64(void);
int32_t sr_darwin_directory(int32_t, const uint8_t *, size_t, const uint8_t *, size_t, uint8_t *, size_t);
int32_t sr_darwin_inspect(int32_t, const uint8_t *, size_t, const uint8_t *, size_t, uint8_t *, size_t);

#endif
