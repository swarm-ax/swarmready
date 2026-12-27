import { crc32, inflateRawSync } from "node:zlib";

import { parseFlakyRecoveryArtifact } from "./flaky-artifact.ts";
import type { FlakyRecoveryArtifact } from "./types.ts";

export const artifactLimit = 128 * 1024;
const name = Buffer.from("swarmready-flaky-recovery.json");

// Accept a single ordinary ZIP entry, including the streamed data descriptor
// used by upload-artifact. Never extract files or follow paths from the archive.
function extract(zip: Buffer): Buffer | null {
  const end = zip.length - 22;
  const start = 30 + name.length;
  const directory = end - 46 - name.length;
  if (
    directory < start ||
    zip.readUInt32LE(end) !== 0x06054b50 ||
    zip.readUInt32LE(end + 4) !== 0 ||
    zip.readUInt16LE(end + 8) !== 1 ||
    zip.readUInt16LE(end + 10) !== 1 ||
    zip.readUInt32LE(end + 12) !== end - directory ||
    zip.readUInt32LE(end + 16) !== directory ||
    zip.readUInt16LE(end + 20) !== 0
  )
    return null;

  const central = zip.subarray(directory, end);
  const flags = central.readUInt16LE(8);
  const method = central.readUInt16LE(10);
  const size = central.readUInt32LE(24);
  const compressed = central.readUInt32LE(20);
  const mode = central.readUInt16LE(40) & 0xf000;
  if (
    central.readUInt32LE(0) !== 0x02014b50 ||
    central.readUInt16LE(6) > 20 ||
    (flags & ~0x808) !== 0 ||
    (method !== 0 && method !== 8) ||
    size > artifactLimit ||
    central.readUInt16LE(28) !== name.length ||
    central.readUInt32LE(30) !== 0 ||
    central.readUInt16LE(34) !== 0 ||
    (central.readUInt32LE(38) & 0x10) !== 0 ||
    (mode !== 0 && mode !== 0x8000) ||
    central.readUInt32LE(42) !== 0 ||
    !central.subarray(46).equals(name)
  )
    return null;

  if (
    zip.readUInt32LE(0) !== 0x04034b50 ||
    !zip.subarray(4, 14).equals(central.subarray(6, 16)) ||
    zip.readUInt16LE(26) !== name.length ||
    zip.readUInt16LE(28) !== 0 ||
    !zip.subarray(30, start).equals(name)
  )
    return null;
  const fields = central.subarray(16, 28);
  const local = zip.subarray(14, 26);
  const after = start + compressed;
  if ((flags & 8) === 0) {
    if (after !== directory || !local.equals(fields)) return null;
  } else {
    if (!local.equals(Buffer.alloc(12)) && !local.equals(fields)) return null;
    const descriptor = zip.subarray(after, directory);
    if (
      !(
        descriptor.length === 12 ||
        (descriptor.length === 16 && descriptor.readUInt32LE(0) === 0x08074b50)
      ) ||
      !descriptor.subarray(-12).equals(fields)
    )
      return null;
  }
  const payload = zip.subarray(start, after);
  let output = payload;
  if (method === 8) {
    // Node returns the engine with info enabled. The Node declarations only model Buffer.
    const inflated = inflateRawSync(payload, {
      info: true,
      maxOutputLength: artifactLimit,
    }) as unknown as { engine: { bytesWritten: number }; buffer: Buffer<ArrayBuffer> };
    if (inflated.engine.bytesWritten !== compressed) return null;
    output = inflated.buffer;
  }
  return output.length === size && crc32(output) === central.readUInt32LE(16) ? output : null;
}

export function decodeArtifact(bytes: Uint8Array): FlakyRecoveryArtifact | null {
  if (bytes.byteLength > artifactLimit) return null;
  try {
    const data = extract(Buffer.from(bytes));
    if (data === null) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return parseFlakyRecoveryArtifact(JSON.parse(text)).artifact;
  } catch {
    return null;
  }
}
