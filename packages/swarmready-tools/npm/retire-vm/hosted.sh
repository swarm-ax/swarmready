#!/usr/bin/env bash
set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends qemu-system-x86 cpio acl
if [[ -c /dev/kvm && ! -w /dev/kvm ]]; then
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  trap 'sudo setfacl -x "u:$(id -u)" /dev/kvm' EXIT
fi
time bash "$(dirname "$0")/run.sh" "$@"
