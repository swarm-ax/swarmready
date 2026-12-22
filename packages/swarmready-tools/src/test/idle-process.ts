// CLI fixtures for later gates need a deterministic idle process view.
import { gate } from "../worktree/gates/checkout-process.ts";
import { linuxProcessMountDefaults } from "../worktree/process-mount.ts";

gate.check = () => undefined;
linuxProcessMountDefaults.processSource = () => ({
  paths: [],
  complete: true,
  partial: false,
  match: () => ({ active: false, exposed: false }),
});
