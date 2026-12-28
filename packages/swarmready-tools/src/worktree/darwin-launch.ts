import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";

import { darwinBudget } from "./darwin.ts";
import { nativeLockFd, type MutatorResult } from "./git.ts";
import type { InodePin } from "./journal.ts";
import { closeOnExec } from "./lock-dir.ts";
import type { RemoveCandidateOptions } from "./remove.ts";
import type { Step7LaunchPayload } from "./seal.ts";
import { repoWitnessScope } from "./stall-witness.ts";
import { activeWitness } from "./witness-context.ts";

// Hold all three identities across the direct spawn. Open only after the
// observer exits so our own descriptors cannot mask real checkout activity.
export async function launchDarwinRemoval(
  options: RemoveCandidateOptions,
  payload: Step7LaunchPayload,
  deadlineMs: number,
  monotonic: () => number,
  launch: (fds: readonly number[], timeoutMs: number) => Promise<MutatorResult>,
): Promise<MutatorResult | undefined> {
  const { processMount, admission, hold, dispatchRecord } = options;
  const { canonicalTarget: target, canonicalAdmin: admin } = payload;
  const scope = repoWitnessScope(options.common);
  const witness = processMount.launchWitness;
  if (!witness || !processMount.readAnchored) return undefined;
  const state = { launched: false };
  try {
    return await witness.wrapHelper<MutatorResult | undefined>(scope, async () => {
      const context = activeWitness();
      const prepared = await context?.prepareHelper(scope);
      if (!context || prepared?.action !== "launch" || prepared.launch.program !== "native")
        return undefined;
      const file = prepared.launch.file;
      const opened: number[] = [];
      let result: MutatorResult | undefined;
      try {
        const fd = openSync(
          file,
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | closeOnExec,
        );
        opened.push(fd);
        if (nativeLockFd(fd, file, "exclusive") !== "ok") return undefined;
        const { view, mountTable } = await processMount.scanBatchWithSnapshot(
          [{ target, admin }],
          undefined,
          { deadlineMs },
        );
        const match = view.match?.(target, undefined, admin);
        if (
          !mountTable ||
          view.failure !== undefined ||
          !match ||
          match.active ||
          match.uncertain !== undefined ||
          view.partial !== false ||
          processMount.diffDetailed(options.baselineMountTable, mountTable, { target, admin })
            .status !== "unchanged" ||
          !(await admission.verifyHeld(hold))
        )
          return undefined;
        const locks = admission.mutatorFds(hold);
        if (
          locks.length !== 2 ||
          payload.lockFds.length !== locks.length ||
          locks.some((value, i) => value !== payload.lockFds[i])
        )
          return undefined;
        const pins = dispatchRecord.pins;
        function pin(path: string, expected: InodePin, dir: boolean) {
          const handle = openSync(
            path,
            constants.O_RDONLY |
              constants.O_NOFOLLOW |
              constants.O_NONBLOCK |
              closeOnExec |
              (dir ? constants.O_DIRECTORY : 0),
          );
          opened.push(handle);
          const st = fstatSync(handle, { bigint: true }),
            named = lstatSync(path, { bigint: true });
          return (
            (dir ? st.isDirectory() : st.isFile()) &&
            named.dev === st.dev &&
            named.ino === st.ino &&
            String(st.dev) === expected.dev &&
            String(st.ino) === expected.ino &&
            String(st.birthtimeNs) === expected.birthtimeNs
          );
        }
        if (
          !pin(target, pins.target, true) ||
          !pin(admin, pins.admin, true) ||
          !pin(join(target, ".git"), pins.gitFile, false)
        )
          return undefined;
        if (nativeLockFd(fd, file, "exclusive") !== "ok") return undefined;
        result = await launchWithinDeadline(deadlineMs, monotonic, (timeout) => {
          state.launched = true;
          return launch([...locks, fd], timeout);
        });
        return result;
      } finally {
        for (const handle of opened) closeSync(handle);
        await context.finishHelper(
          scope,
          file,
          result?.timedOut === true || result?.groupSurvived === true,
          undefined,
        );
      }
    });
  } catch (error) {
    if (state.launched) throw error;
    return undefined;
  }
}

export function launchWithinDeadline(
  deadline: number,
  monotonic: () => number,
  launch: (timeoutMs: number) => Promise<MutatorResult>,
): Promise<MutatorResult> | undefined {
  const timeout = darwinBudget(deadline, monotonic(), 2147483647);
  return timeout > 0 ? launch(timeout) : undefined;
}
