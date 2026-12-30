#!/usr/bin/env bash
# Run from the repository root after building dist. Only the pinned guest tools,
# compiled CLI and test driver enter the VM. No host mounts or network devices.
set -euo pipefail
here=$(realpath "$(dirname "$0")")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() {
  echo "Strict retirement: $1" >&2
  exit 1
}
[[ $(uname -m) == x86_64 && -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] ||
  fail "KVM unavailable. Use an x64 runner with read and write access to /dev/kvm."
root=$work/root
mkdir -p "$root"/{usr/bin,dev,proc,sys,tmp,var/tmp,etc,root,tools,packages/swarmready-tools/npm}
while read -r hash url; do
  name=${url##*/}
  file=$work/$name
  curl --retry 3 --fail --silent --location "$url" -o "$file" ||
    fail "Cannot download $name from $url. Check the archive URL and retry."
  echo "$hash  $file" | sha256sum --check --status ||
    fail "SHA-256 mismatch for $name. Verify $url against amd64.lock before retrying."
  case "$name" in
    linux-image-*) dpkg-deb -x "$file" "$work/linux" ;;
    node-*) tar -xJf "$file" -C "$root/usr" --strip-components=1 --wildcards '*/bin/node' ;;
    *) dpkg-deb -x "$file" "$root" ;;
  esac
done < "$here/amd64.lock"

case ${1-} in
  linked|installed) echo "$1" > "$root/layout" ;;
  *) fail "Pass linked or installed to select the retirement binaries." ;;
esac
cp -a "$here/../retirement" "$root/packages/swarmready-tools/npm/"
cp tools/git.ts "$root/tools/"
cp package.json "$root/"
cp -r packages/swarmready-tools/{package.json,dist} "$root/packages/swarmready-tools/"
cp "$here/../retire-smoke.ts" "$here/../retire-publication.ts" "$root/packages/swarmready-tools/npm/"
cd "$work"
ln -s usr/bin root/bin
ln -s usr/lib root/lib
ln -s usr/lib64 root/lib64
for tool in env dirname sed mount poweroff ln chmod; do ln -s busybox "root/usr/bin/$tool"; done
echo 'root:x:0:0:root:/root:/bin/sh' > root/etc/passwd
echo 'root:x:0:' > root/etc/group
cat >root/init <<'INIT'
#!/bin/sh
set -e
export PATH=/usr/bin:/bin HOME=/root NO_COLOR=1
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
exec </dev/null >/dev/console 2>&1
ln -s /proc/self/fd /dev/fd
chmod 1777 /tmp /var/tmp
read -r layout </layout
if node packages/swarmready-tools/npm/retire-smoke.ts strict "$layout" </dev/null; then
  echo RETIRE-STRICT-PASS
fi
poweroff -f
INIT
chmod +x root/init
truncate -s 1G disk
mkfs.ext4 -q -F -d root disk

mkdir -p boot/{dev,newroot}
cp root/usr/bin/busybox boot/
xz -dc linux/usr/lib/modules/*/kernel/drivers/block/virtio_blk.ko.xz >boot/virtio_blk.ko
cat >boot/init <<'INIT'
#!/busybox sh
set -e
/busybox mount -t devtmpfs devtmpfs /dev
/busybox insmod /virtio_blk.ko
/busybox mount -t ext4 /dev/vda /newroot
exec /busybox switch_root /newroot /init
INIT
chmod +x boot/init
(cd boot && find . | cpio --quiet -o -H newc) > initrd
kernel=(linux/boot/vmlinuz-*)
echo "Retirement guest amd64 kvm"
time timeout 360 qemu-system-x86_64 -machine pc -accel kvm -cpu host -m 2048 -smp 2 \
  -no-reboot -display none -serial stdio -monitor none -nic none \
  -drive file=disk,if=none,id=root,format=raw -device virtio-blk-pci,drive=root \
  -kernel "${kernel[0]}" -initrd initrd -append "console=ttyS0 quiet panic=-1" \
  </dev/null | tr -d '\r' | tee result || {
    status=$?
    if [[ $status == 124 ]]; then
      fail "QEMU timed out after 360 s. Inspect the guest console for the last completed scenario."
    fi
    fail "Guest pipeline exited with status $status. Check KVM access and the QEMU output above."
  }
grep -qx RETIRE-STRICT-PASS result ||
  fail "Missing RETIRE-STRICT-PASS. Inspect the guest console for boot or scenario failures."
