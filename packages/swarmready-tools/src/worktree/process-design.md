# Linux checkout process inspection

This is the public summary of the [design review for #423](https://github.com/swarm-ax/swarmready/issues/423#issuecomment-7792725450). A process can use a checkout without ever seeing its original path. For example, binding only the checkout’s `src` directory at `/app` hides the checkout root from an ancestor walk.

## Findings and decisions

- **B1. Overlay layers.** Resolve absolute lower, data, upper and work directories against the inspector and mounting namespace. A reference under an overlay with a relative or unknown layer keeps the checkout.
- **B2. Detached mounts.** Compare each live procfs link’s device and inode with the path under the inspector or task root. Retry once. An unresolved identity on the checkout device keeps it.
- **B3. Inherited files.** Match references against translations from every observed namespace. A process can retain a descriptor across a root change.
- **B4. Chroot.** Read one table per namespace from a task at its root when possible. Shift mountpoints by the reader’s root when only a partial chroot view exists. Verify identities in both coordinate systems. Retry a changing table once.
- **B5. Process roots.** Inspect each task’s root and working directory. Inspect descriptors, the executable and file mappings on the leader or on surviving tasks when the leader has exited.
- **B6. Mappings.** A library loaded from the checkout can remain mapped after its descriptor closes. Apply the unreadable-process policy to mapping failures too.
- **B7. NFS.** A second mount with the same device or server and export keeps the checkout even without a reference. Include the mountpoint in the diagnostic.
- **B8. Namespace visibility.** Inspect readable tasks across namespaces independently of container checks.

## Pass deadline

Run process inspection in one [supervised child](supervise-process.ts) per pass so that stalled filesystem I/O cannot block inventory. The two-second deadline covers process and mount discovery, the retry and every candidate match. The child runs from `/` with `LC_ALL=C` and `PATH=/usr/bin:/bin`. On Linux it closes inherited descriptors above stderr before scanning, keeping the stall witness descriptor when present.

Both runtimes collect at most 16 MiB of stdout through a pipe. They require exit zero, clean stdout EOF and an empty process group before the deadline. A surviving group is killed. At timeout the supervisor closes its pipes and sends SIGKILL to the group without waiting for stalled kernel I/O. A descendant that leaves the group and holds stdout open still prevents acceptance. An expired or failed scan keeps every candidate that reaches the process gate with `unknown-checkout-process`. On macOS the process view remains incomplete even when the scanner returns successfully.

A configured ownership command must produce one complete JSON document through the same transport. Malformed or extra data keeps the affected checkouts.

## Mount identification

- **Checkout mount.** Take the checkout’s mount from the kernel: open it with `O_PATH` and read `mnt_id` from `/proc/self/fdinfo`. Exclude only that entry, by mount ID, when looking for other views.
- **Other paths.** Walk parent IDs from the namespace root. At each step take the child mount crossed first, so a stack ends at its top whatever the table order (`mount --move`, `MOVE_MOUNT_BENEATH`, a later mount over an ancestor). Two children at one point keep the checkout.
- **Nested mounts.** Any mount strictly inside the checkout keeps it, because removal descends into it. The diagnostic names the mountpoint.
- **Stacked checkout.** A checkout on an overlay also matches through its upper directory. A checkout on a FUSE or shiftfs view with a path source, such as bindfs, also matches through that source. Other stacked checkouts keep: ecryptfs, aufs, and FUSE without a path source.
- **Stacked views elsewhere.** Translate each overlay layer or path FUSE source into the filesystem root first, then through the bind root to its mount point. Follow each matching view through its device and root across namespaces, visiting the shortest paths first. Reaching eight stacked hops keeps the checkout and names the last view's mountpoint when no reference was found. aufs and FUSE with `allow_other` or `allow_root` but no path source keep checkouts that have references under them. FUSE without those options and without a path source is not followed, because only its owner can use it.
- **Layer links.** Follow layer symlinks one component at a time below each namespace’s root. Opening a path through `/proc/PID/root` would resolve an absolute link against the inspector’s root. A layer that no namespace resolves (missing, or a link loop) keeps checkouts with references under its overlay. Without search permission, compare the layer text as written.
- **Inspector root.** Compare `/` with PID 1’s root when it is readable. A chrooted inspector sees only part of its namespace.
- **Threads.** Skip a thread whose working directory and root stat to the leader’s objects. Stop at a leader that denies access: its threads share its credentials.

## Verification and limits

The numbered cases in [the process fixtures](ownership.process.test.ts) and [the mount shapes](mounts.test.ts) supply procfs data without privileges. The kernel tests run only on Linux as root with private mount namespaces available. The idle control reaches the next gate. An inventory result of `inspection-incomplete` still keeps the checkout.

These can escape the check:

- an inotify watch, an interpreted script without a retained file reference, or an unreferenced mount;
- a worker with its own descriptor table, holding a file invisible to its live leader;
- a detached overlay that wraps the checkout, or a nested btrfs subvolume reached through a detached mount;
- an encrypting stacked filesystem used as a layer source, such as ecryptfs or gocryptfs, whose names do not match the checkout’s;
- a layer path that names a different directory now than when the overlay was mounted;
- a FUSE mount without `allow_other`, `allow_root` or a path source;
- a process or mount that appears after the scan.

Relative overlay layers, as Docker’s overlay2 uses, keep every checkout while a container has references under its root.

## Cost

Inventory of 20 checkouts. Each row removes one cost centre from the first #481 head; medians of 9 rotated CLI rounds after warm-up.

| Cost centre                                                                                   |   Root | Unprivileged |
| --------------------------------------------------------------------------------------------- | -----: | -----------: |
| Inventory total                                                                               | 321 ms |       185 ms |
| `maps` reads                                                                                  |  50 ms |        11 ms |
| mountinfo translation: per-task `ns/mnt`, foreign tables, re-read, parse, matcher, 20 matches |  73 ms |        20 ms |
| Descriptor scan with identity checks                                                          |  37 ms |        17 ms |
| Everything else                                                                               | 161 ms |       137 ms |
| … of which inventory without the process scan                                                 |  85 ms |        76 ms |
| … of which the scan base: enumeration, task links with identity, own table, denied tasks      | ≈73 ms |       ≈61 ms |

Second #481 round, same 20 checkouts, measured before the rebase onto #482. CLI medians of rotated rounds after warm-up (21 rounds for the first three columns, 11 for the single cuts); runs spread about ±30 ms as root.

| CLI inventory | First head | No cuts | Cut A only | Cut B only | Both cuts |
| ------------- | ---------: | ------: | ---------: | ---------: | --------: |
| Root          |     514 ms |  561 ms |     566 ms |     541 ms |    535 ms |
| Unprivileged  |     368 ms |  380 ms |     332 ms |     373 ms |    335 ms |

Cut A skips the remaining tasks of a process whose leader denies access; it did not fire as root on the measured host. Cut B skips a thread whose mount namespace, `cwd` and `root` match the leader's by device and inode. In-process attribution of one scan plus 20 matches, through a wrapper around the process interface that inflates per-call cost (median of 7 rotated passes, warm):

| Cost centre                                  | Root, first head | Root, both cuts | Unprivileged, first head | Unprivileged, both cuts |
| -------------------------------------------- | ---------------: | --------------: | -----------------------: | ----------------------: |
| Total                                        |           246 ms |          247 ms |                   111 ms |                   92 ms |
| `maps` reads                                 |            45 ms |           44 ms |                    10 ms |                   10 ms |
| `ns/mnt` links and mountinfo reads           |            30 ms |           30 ms |                    11 ms |                   16 ms |
| Overlay layer and FUSE source links (new)    |                – |           20 ms |                        – |                    5 ms |
| Descriptor scan                              |            36 ms |           36 ms |                    12 ms |                   12 ms |
| Task `cwd`/`root` links with identity checks |            38 ms |           14 ms |                    21 ms |                    4 ms |
| Denied-process status                        |             0 ms |            0 ms |                    21 ms |                    7 ms |
| Parse, matcher build, ancestors, 20 matches  |            62 ms |           80 ms |                    23 ms |                   25 ms |
| Everything else: enumeration, `exe`          |            32 ms |           19 ms |                    13 ms |                   14 ms |

Layer links are resolved once per namespace that lists the layer; cloned namespaces repeat the work (5265 link reads as root on the measured host).

The [pass deadline](#pass-deadline) moved the scan into a supervised child. Same 20 checkouts against main (c9a752a), medians of 11 rotated CLI rounds after warm-up on 32 logical CPUs, wall time:

| CLI inventory |   Main | Scan in process (251b395) | Supervised scan | Load    |
| ------------- | -----: | ------------------------: | --------------: | ------- |
| Root          | 178 ms |                    420 ms |          465 ms | 3.6–4.1 |
| Unprivileged  | 174 ms |                    239 ms |          298 ms | 3.8–4.1 |

In process, the scan alone takes about the same on both heads: 213 and 219 ms as root, 75 and 76 ms unprivileged. Measured from the caller, the supervised pass takes 279 ms as root and 123 ms unprivileged. The child's Node start and module load add about 50–60 ms per pass.
