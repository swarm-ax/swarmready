import { closeSync, constants, fstatSync, openSync, readSync, opendirSync } from "node:fs";

export type ExportTable = "nfs" | "smb";
const limit = 1024 * 1024;
function optional<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function read(path: string, remaining: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > remaining) throw new Error("Invalid export table");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error("Export table changed");
    return bytes.toString("latin1", 0, offset);
  } finally {
    closeSync(fd);
  }
}

// An absent service is common. Once discovered, a broken table or a vanished
// fragment makes the snapshot unusable. Never run a privileged helper.
export function readExportTable(kind: ExportTable): string {
  if (kind === "smb") return optional(() => read("/etc/samba/smb.conf", limit)) ?? "";
  const active = optional(() => read("/var/lib/nfs/etab", limit));
  if (active !== undefined) return active;
  let text = optional(() => read("/etc/exports", limit)) ?? "";
  const dir = optional(() => opendirSync("/etc/exports.d"));
  if (dir) {
    try {
      for (let count = 0; ; count++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (count >= 256) throw new Error("Too many export fragments");
        if (entry.name.endsWith(".exports") && !entry.name.startsWith("."))
          text += "\n" + read("/etc/exports.d/" + entry.name, limit - text.length - 1);
      }
    } finally {
      dir.closeSync();
    }
  }
  return text;
}

export function exportPaths(readTable: (kind: ExportTable) => string): string[] | null {
  const paths: string[] = [];
  try {
    for (const kind of ["nfs", "smb"] as const) {
      const text = readTable(kind);
      if (text.includes("\0") || text.includes("\\000") || text.length > limit) return null;
      let section = "",
        hasPath = false;
      for (const raw of text.split("\n")) {
        let end = raw.length;
        while (end > 0 && " \t\r".includes(raw.charAt(end - 1))) end--;
        const line = raw.slice(0, end).replace(/^[ \t]+/u, "");
        if (!line || line.startsWith("#") || (kind === "smb" && line.startsWith(";"))) continue;
        if (line.endsWith("\\")) return null;
        if (kind === "nfs") {
          const token = line.split(/[ \t]/u, 1)[0];
          if (token === undefined || !token.startsWith("/") || /\\(?![0-3][0-7]{2})/u.test(token))
            return null;
          paths.push(
            token.replace(/\\([0-3][0-7]{2})/gu, (_, octal: string) =>
              String.fromCharCode(Number.parseInt(octal, 8)),
            ),
          );
          continue;
        }
        if (line.startsWith("[")) {
          if (
            !line.endsWith("]") ||
            !line.slice(1, -1) ||
            (section && section !== "global" && !hasPath)
          )
            return null;
          section = line.slice(1, -1).toLowerCase();
          hasPath = false;
          continue;
        }
        const eq = line.indexOf("=");
        if (eq <= 0 || !section) return null;
        const key = line.slice(0, eq).replace(/[ \t]/gu, "").toLowerCase();
        if (["include", "copy", "configfile", "registryshares"].includes(key)) return null;
        const value = line.slice(eq + 1).replace(/^[ \t]+/u, "");
        if (key === "configbackend" && value.toLowerCase() !== "file") return null;
        if (key === "usersharemaxshares" && !/^0+$/u.test(value)) return null;
        if (key === "path" || key === "directory") {
          if (!value.startsWith("/") || value.includes("%")) return null;
          paths.push(value);
          hasPath = true;
        }
      }
      if (section && section !== "global" && !hasPath) return null;
    }
    return paths;
  } catch {
    return null;
  }
}
