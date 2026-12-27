#!/usr/bin/env bash
set -euo pipefail
case "$(uname -m)" in
  x86_64) package=qemu-system-x86 ;;
  aarch64) package=qemu-system-arm ;;
  *) exit 1 ;;
esac
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends "$package" cpio acl
if [[ -c /dev/kvm && ! -w /dev/kvm ]]; then
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  trap 'sudo setfacl -x "u:$(id -u)" /dev/kvm' EXIT
fi
time bash "$(dirname "$0")/run.sh"
