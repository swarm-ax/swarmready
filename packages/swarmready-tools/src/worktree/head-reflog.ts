import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

const maxReflogBytes = 16 * 1024 * 1024;
// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component.
const noFollowAny = process.platform === "darwin" ? 0x20000000 : 0;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | noFollowAny;
const dirFlags = readFlags | constants.O_DIRECTORY;

// Each unbounded field is delimited by a character it cannot contain.
// Git can omit the tab when recording an update without a message.
const reflogEntry =
  /^(?:[0-9a-f]{40} [0-9a-f]{40}|[0-9a-f]{64} [0-9a-f]{64}) [^<>\r\n]* <[^<>\r\n]*> ([0-9]+) [+-][0-9]{4}(?:\t[^\r\n]*)?$/u;

function entriesAreIdle(text: string, cutoff: number, expired: () => boolean): boolean {
  let start = 0;
  while (start < text.length) {
    if (expired()) return false;
    const end = text.indexOf("\n", start);
    if (end < 0) return false;
    const line = text.slice(start, end);
    if (line.includes("\0")) return false;
    const seconds = reflogEntry.exec(line)?.[1];
    if (seconds === undefined) return false;
    const timestamp = Number(seconds) * 1000;
    if (!Number.isSafeInteger(timestamp) || timestamp > cutoff) return false;
    start = end + 1;
  }
  return !expired();
}

function unchanged(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

export function headReflogIsIdle(admin: string, cutoff: number, expired: () => boolean): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  const fds: number[] = [];
  try {
    const adminFd = openSync(admin, dirFlags);
    fds.push(adminFd);
    const adminStat = fstatSync(adminFd, { bigint: true });
    const logs = join(admin, "logs");
    const logsFd = openSync(
      process.platform === "linux" ? join("/proc/self/fd", String(adminFd), "logs") : logs,
      dirFlags,
    );
    fds.push(logsFd);
    const logsStat = fstatSync(logsFd, { bigint: true });
    const head = join(logs, "HEAD");
    const anchoredHead =
      process.platform === "linux" ? join("/proc/self/fd", String(logsFd), "HEAD") : head;
    const before = lstatSync(anchoredHead, { bigint: true });
    if (
      !before.isFile() ||
      before.size <= 0n ||
      before.size > BigInt(maxReflogBytes) ||
      (before.mode & 0o444n) === 0n
    )
      return false;
    const fd = openSync(anchoredHead, readFlags);
    fds.push(fd);
    if (!unchanged(before, fstatSync(fd, { bigint: true }))) return false;
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      if (expired()) return false;
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) return false;
      offset += count;
    }
    return (
      entriesAreIdle(bytes.toString("utf8"), cutoff, expired) &&
      unchanged(before, fstatSync(fd, { bigint: true })) &&
      unchanged(adminStat, lstatSync(admin, { bigint: true })) &&
      unchanged(logsStat, lstatSync(logs, { bigint: true })) &&
      unchanged(before, lstatSync(head, { bigint: true }))
    );
  } catch {
    return false;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
