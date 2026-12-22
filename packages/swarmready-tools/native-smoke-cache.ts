import { resolve } from "node:path";

export function nativeSmokeCacheRoot(rawCacheRoot: string | undefined): string | undefined {
  const cacheRoot = rawCacheRoot?.trim() ?? "";
  return cacheRoot === "" ? undefined : resolve(cacheRoot);
}
