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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validName(value: unknown): value is string {
  return typeof value === "string" && /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value);
}
function absentOrFalse(value: unknown): boolean {
  return value === undefined || value === false;
}
function isConclusivelyInactive(
  container: Record<string, unknown>,
  inspect: Record<string, unknown>,
): boolean {
  const { State: status } = container;
  const state = inspect.State;
  if ((status !== "created" && status !== "exited") || !isRecord(state)) return false;
  if (
    container.Status !== undefined &&
    (typeof container.Status !== "string" ||
      /removal\s+in\s+progress|\bremoving\b/iu.test(container.Status))
  )
    return false;
  if (container.Pid !== undefined && container.Pid !== 0) return false;
  return (
    state.Status === status &&
    state.Running === false &&
    state.Paused === false &&
    state.Restarting === false &&
    state.Dead === false &&
    state.Pid === 0 &&
    [container, inspect, state].every(
      (record) => absentOrFalse(record.RemovalInProgress) && absentOrFalse(record.Removing),
    )
  );
}
function object(socket: string, value: unknown): Record<string, unknown> {
  if (!isRecord(value))
    throw fail("container runtime socket " + socket + ": unexpected runtime record");
  return value;
}
function name(socket: string, value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value))
    throw fail("container runtime socket " + socket + ": invalid runtime ID");
  return value;
}
function canonical(socket: string, value: unknown, kind: string, containerId: string) {
  const context = "container runtime socket " + socket + ": container " + containerId + " ";
  if (typeof value !== "string" || !value.startsWith("/"))
    throw fail(context + "expected absolute " + kind + " path");
  try {
    return scanRealpath(value);
  } catch (error) {
    const code = errorCode(error);
    throw fail(
      context + kind + " could not be resolved" + (code === undefined ? "" : " (" + code + ")"),
      code,
      error,
    );
  }
}
async function volume(socket: string, mount: Record<string, unknown>, containerId: string) {
  const { Driver, Options } = object(
    socket,
    await query(socket, "/volumes/" + name(socket, mount.Name)),
  );
  name(socket, Driver);
  const options = Options === null ? {} : object(socket, Options);
  if (Driver === "local" && options.o !== undefined) {
    if (typeof options.o !== "string")
      throw fail("container runtime socket " + socket + ": invalid volume options");
    if (options.o.split(",").some((flag) => flag === "bind" || flag === "rbind"))
      return canonical(socket, options.device, "volume device", containerId);
  }
  return canonical(
    socket,
    object(socket, await query(socket, "/info")).DockerRootDir,
    "runtime data root",
    containerId,
  );
}
export async function containerMounts(
  sockets: string[],
  onAbsent?: () => void,
  allowlist: readonly ContainerMountRule[] = [],
): Promise<((target: string) => boolean) & { matches: (targets: string[]) => ContainerMount[] }> {
  let inspected = false;
  const mounts: ContainerMount[] = [];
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
    const idCounts = new Map<string, number>();
    for (const item of containers) {
      if (!isRecord(item) || typeof item.Id !== "string") continue;
      const key = item.Id.toLowerCase();
      idCounts.set(key, (idCounts.get(key) ?? 0) + 1);
    }
    for (const container of containers) {
      const containerRecord = object(socket, container);
      const { Id, Names, Image } = containerRecord;
      const id = name(socket, Id);
      const inspect = object(socket, await query(socket, "/containers/" + id + "/json"));
      const { Mounts } = inspect;
      if (!Array.isArray(Mounts))
        throw fail("container runtime socket " + socket + ": missing mount list");
      const names =
        Array.isArray(Names) && Names.every(validName)
          ? Names.map((n) => n.replace(/^\//u, "")).sort()
          : [];
      const consistent =
        idCounts.get(id.toLowerCase()) === 1 &&
        (inspect.Id === undefined || inspect.Id === id) &&
        (Names === undefined || names.length > 0) &&
        (inspect.Name === undefined ||
          (validName(inspect.Name) &&
            (Names === undefined || names.includes(inspect.Name.replace(/^\//u, "")))));
      if (consistent && isConclusivelyInactive(containerRecord, inspect)) continue;
      const image = typeof Image === "string" ? Image : undefined;
      // Inspect.Image is an image ID. Match the exact reference from the list.
      const identity =
        consistent && image !== undefined && image.trim() !== "" && names.length === 1;
      for (const value of Mounts) {
        const mount = object(socket, value);
        if (mount.Type === "tmpfs") continue;
        if (mount.Type !== "bind" && mount.Type !== "volume")
          throw fail("container runtime socket " + socket + ": unknown mount type");
        const source =
          mount.Type === "bind"
            ? canonical(socket, mount.Source, "bind source", id)
            : await volume(socket, mount, id);
        const destination = typeof mount.Destination === "string" ? mount.Destination : undefined;
        const mode = mount.RW === false ? "ro" : mount.RW === true ? "rw" : "unknown";
        if (
          mount.Type === "bind" &&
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
        mounts.push({ id, names, image, source, destination, mode });
      }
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
