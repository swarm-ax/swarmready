import { lstatSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";

import { scanRealpath } from "./git.ts";
import { hasUserinfo } from "./remote-url.ts";
import type { ContainerMountRule } from "./user-config.ts";

export interface ContainerMount {
  id: string;
  names: string[];
  image: string | undefined;
  source: string;
  destination: string | undefined;
  mode: "ro" | "rw" | "unknown";
}

export function containerNext(mounts: ContainerMount[] | undefined): string {
  const command = "docker ps && podman ps";
  if (mounts === undefined || mounts.length === 0) return command;
  const details = mounts
    .map((m) =>
      JSON.stringify(m, (_key, value: unknown) =>
        typeof value === "string" && hasUserinfo(value) ? "[redacted]" : value,
      ).replace(
        /[\u007f-\u009f\u2028\u2029$\x60']/gu,
        (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
      ),
    )
    .sort();
  return command + " # " + details.join(" ");
}

export function runtimeSockets(env: NodeJS.ProcessEnv): string[] {
  const paths = ["/var/run/docker.sock", "/run/podman/podman.sock"];
  const dir = env.XDG_RUNTIME_DIR;
  if (dir !== undefined && dir !== "")
    paths.push(join(dir, "docker.sock"), join(dir, "podman/podman.sock"));
  for (const host of [env.DOCKER_HOST, env.CONTAINER_HOST]) {
    if (host === undefined || host === "") continue;
    if (!host.startsWith("unix:///")) throw new Error("Expected a local runtime socket");
    paths.push(host.slice(7));
  }
  return [...new Set(paths)];
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && code !== "" ? code : undefined;
}
function fail(message: string, code?: string, cause?: unknown): Error {
  return Object.assign(
    new Error(message, cause === undefined ? undefined : { cause }),
    code === undefined ? {} : { code },
  );
}
function socketAccessError(socket: string, error: unknown): Error {
  const code = errorCode(error);
  if (code !== undefined) {
    if (code === "EACCES" || code === "EPERM") {
      const path = hasUserinfo(socket)
        ? "[redacted]"
        : JSON.stringify(socket)
            .slice(1, -1)
            .replace(
              /[\u007f-\u009f\u2028\u2029]/gu,
              (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
            );
      return fail(
        "container runtime socket " +
          path +
          " not accessible (" +
          code +
          "). Grant access to the socket or set containers: none in user or host configuration if no runtime can see the checkout.",
        code,
        error,
      );
    }
    if (code.startsWith("HPE_"))
      return fail(
        "container runtime socket " + socket + ": invalid HTTP response (" + code + ")",
        code,
        error,
      );
    return fail(
      "container runtime socket " + socket + " not accessible (" + code + ")",
      code,
      error,
    );
  }
  const kind = error instanceof Error ? error.name : "Error";
  return fail(
    "container runtime socket " + socket + ": runtime request failed (" + kind + ")",
    undefined,
    error,
  );
}

// The process worker's deadline covers connect, response, and realpath together.
function query(socketPath: string, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let oversized = false;
    const onError = (error: unknown) =>
      reject(
        oversized
          ? fail("container runtime socket " + socketPath + ": response too large")
          : socketAccessError(socketPath, error),
      );
    const request = get({ socketPath, path, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", onError);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          oversized = true;
          response.destroy(new Error("Runtime response too large"));
        } else chunks.push(chunk);
      });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          reject(
            fail(
              "container runtime socket " +
                socketPath +
                ": HTTP status " +
                String(response.statusCode ?? "unknown"),
            ),
          );
          return;
        }
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        } catch (error) {
          const code = errorCode(error);
          reject(
            fail(
              "container runtime socket " +
                socketPath +
                ": invalid UTF-8 encoding in response" +
                (code === undefined ? "" : " (" + code + ")"),
              code,
              error,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch (error) {
          const kind = error instanceof Error ? error.name : "Error";
          reject(
            fail(
              "container runtime socket " + socketPath + ": invalid JSON response (" + kind + ")",
              undefined,
              error,
            ),
          );
        }
      });
    });
    request.on("error", onError);
  });
}

function object(socket: string, value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw fail("container runtime socket " + socket + ": unexpected runtime record");
  return value as Record<string, unknown>;
}
function name(socket: string, value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value))
    throw fail("container runtime socket " + socket + ": invalid runtime ID");
  return value;
}
function canonical(
  socket: string,
  value: unknown,
  kind: string,
  containerId: string,
  resolve: (path: string) => string,
) {
  const context = "container runtime socket " + socket + ": container " + containerId + " ";
  if (typeof value !== "string" || !value.startsWith("/"))
    throw fail(context + "expected absolute " + kind + " path");
  try {
    return resolve(value);
  } catch (error) {
    const code = errorCode(error);
    throw fail(
      context + kind + " could not be resolved" + (code === undefined ? "" : " (" + code + ")"),
      code,
      error,
    );
  }
}
const MAX_CONCURRENT_QUERIES = 8;

interface SocketClient {
  inspectContainer: (id: string) => Promise<unknown>;
  getVolume: (volumeName: string) => Promise<unknown>;
  getInfo: () => Promise<unknown>;
  abort: (error: unknown) => void;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function createSocketClient(socket: string): SocketClient {
  let active = 0;
  let failed = false;
  let firstError: Error | undefined;
  const waiting: (() => void)[] = [];
  let infoPromise: Promise<unknown> | undefined;
  const volumeCache = new Map<string, Promise<unknown>>();

  const drain = () => {
    while (waiting.length > 0 && (failed || active < MAX_CONCURRENT_QUERIES)) {
      const next = waiting.shift();
      if (next !== undefined) next();
    }
  };
  const abort = (error: unknown) => {
    if (!failed) {
      failed = true;
      firstError = toError(error);
    }
    drain();
  };
  const runLimited = (path: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const start = () => {
        if (failed) {
          reject(firstError ?? new Error("container runtime request aborted"));
          return;
        }
        active += 1;
        query(socket, path).then(
          (value) => {
            active -= 1;
            drain();
            resolve(value);
          },
          (error: unknown) => {
            active -= 1;
            abort(error);
            reject(toError(error));
          },
        );
      };
      if (failed) reject(firstError ?? new Error("container runtime request aborted"));
      else if (active < MAX_CONCURRENT_QUERIES) start();
      else waiting.push(start);
    });

  return {
    inspectContainer: (id: string) => runLimited("/containers/" + id + "/json"),
    getVolume: (volumeName: string) => {
      let cached = volumeCache.get(volumeName);
      if (cached === undefined) {
        cached = runLimited("/volumes/" + volumeName);
        volumeCache.set(volumeName, cached);
      }
      return cached;
    },
    getInfo: () => {
      infoPromise ??= runLimited("/info");
      return infoPromise;
    },
    abort,
  };
}

async function mapBounded(
  items: readonly unknown[],
  limit: number,
  fn: (item: unknown) => Promise<ContainerMount[]>,
): Promise<ContainerMount[][]> {
  const results: ContainerMount[][] = items.map(() => []);
  let nextIndex = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await fn(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const count = Math.min(limit, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < count; i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

async function volume(
  client: SocketClient,
  socket: string,
  volumeName: string,
  containerId: string,
  resolve: (path: string) => string,
) {
  const { Driver, Options } = object(socket, await client.getVolume(volumeName));
  name(socket, Driver);
  const options = Options === null ? {} : object(socket, Options);
  if (Driver === "local" && options.o !== undefined) {
    if (typeof options.o !== "string")
      throw fail("container runtime socket " + socket + ": invalid volume options");
    if (options.o.split(",").some((flag) => flag === "bind" || flag === "rbind"))
      return canonical(socket, options.device, "volume device", containerId, resolve);
  }
  return canonical(
    socket,
    object(socket, await client.getInfo()).DockerRootDir,
    "runtime data root",
    containerId,
    resolve,
  );
}
export async function containerMounts(
  sockets: string[],
  onAbsent?: () => void,
  allowlist: readonly ContainerMountRule[] = [],
  resolveRealpath: (path: string) => string = scanRealpath,
): Promise<((target: string) => boolean) & { matches: (targets: string[]) => ContainerMount[] }> {
  let inspected = false;
  const mounts: ContainerMount[] = [];
  const realpathCache = new Map<string, string>();
  const resolvePath = (path: string): string => {
    const cached = realpathCache.get(path);
    if (cached !== undefined) return cached;
    const resolved = resolveRealpath(path);
    realpathCache.set(path, resolved);
    return resolved;
  };
  for (const socket of sockets) {
    if (!socket.startsWith("/") || Buffer.byteLength(socket) > 107)
      throw new Error("Invalid runtime socket");
    try {
      lstatSync(socket);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw socketAccessError(socket, error);
    }
    const containers = await query(socket, "/containers/json");
    inspected = true;
    if (!Array.isArray(containers))
      throw fail("container runtime socket " + socket + ": missing container list");
    const client = createSocketClient(socket);
    const perContainer = await mapBounded(containers, MAX_CONCURRENT_QUERIES, async (container) => {
      try {
        const { Id, Names, Image } = object(socket, container);
        const id = name(socket, Id);
        const inspect = object(socket, await client.inspectContainer(id));
        const { Mounts } = inspect;
        const names =
          Array.isArray(Names) &&
          Names.every(
            (n: unknown): n is string =>
              typeof n === "string" && /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(n),
          )
            ? Names.map((n) => n.replace(/^\//u, "")).sort()
            : [];
        const image = typeof Image === "string" ? Image : undefined;
        // Inspect.Image is an image ID. Match the exact reference from the list.
        const identity =
          image !== undefined &&
          image.trim() !== "" &&
          names.length === 1 &&
          (inspect.Id === undefined || inspect.Id === id) &&
          (inspect.Name === undefined ||
            (typeof inspect.Name === "string" && names[0] === inspect.Name.replace(/^\//u, "")));
        if (!Array.isArray(Mounts))
          throw fail("container runtime socket " + socket + ": missing mount list");
        const validated: { mount: Record<string, unknown>; value: string; isVolume: boolean }[] =
          [];
        for (const value of Mounts) {
          const mount = object(socket, value);
          if (mount.Type === "tmpfs") continue;
          if (mount.Type !== "bind" && mount.Type !== "volume")
            throw fail("container runtime socket " + socket + ": unknown mount type");
          if (mount.Type === "bind") {
            validated.push({
              mount,
              value: canonical(socket, mount.Source, "bind source", id, resolvePath),
              isVolume: false,
            });
          } else {
            validated.push({
              mount,
              value: name(socket, mount.Name),
              isVolume: true,
            });
          }
        }
        const resolvedSources = await Promise.all(
          validated.map((entry) =>
            entry.isVolume
              ? volume(client, socket, entry.value, id, resolvePath)
              : Promise.resolve(entry.value),
          ),
        );
        const containerList: ContainerMount[] = [];
        for (let i = 0; i < validated.length; i += 1) {
          const entry = validated[i];
          const source = resolvedSources[i];
          if (entry === undefined || source === undefined) continue;
          const { mount, isVolume } = entry;
          const destination = typeof mount.Destination === "string" ? mount.Destination : undefined;
          const mode = mount.RW === false ? "ro" : mount.RW === true ? "rw" : "unknown";
          if (
            !isVolume &&
            identity &&
            mode === "ro" &&
            allowlist.some(
              (rule) =>
                rule.source === source &&
                rule.destination === destination &&
                (rule.image === undefined || rule.image === image) &&
                (rule.name === undefined || names[0] === rule.name.replace(/^\//u, "")),
            )
          )
            continue;
          containerList.push({ id, names, image, source, destination, mode });
        }
        return containerList;
      } catch (error) {
        client.abort(error);
        throw error;
      }
    });
    for (const list of perContainer) {
      for (const item of list) mounts.push(item);
    }
  }
  if (!inspected) onAbsent?.();
  const matches = (targets: string[]) =>
    mounts.filter(({ source }) =>
      targets.some(
        (target) =>
          source === "/" ||
          source === target ||
          source.startsWith(target + "/") ||
          target.startsWith(source + "/"),
      ),
    );
  return Object.assign((target: string) => matches([target]).length > 0, { matches });
}
