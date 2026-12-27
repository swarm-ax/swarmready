#!/usr/bin/env bash
# Run from the repository root after building dist. Only the pinned guest tools,
# compiled CLI and test driver enter the VM. No host mounts or network devices.
set -euo pipefail
here=$(realpath "$(dirname "$0")")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
arch=$(dpkg --print-architecture)
case "$arch" in
  amd64) qemu=qemu-system-x86_64; machine=pc; console=ttyS0 ;;
  arm64) qemu=qemu-system-aarch64; machine=virt; console=ttyAMA0 ;;
  *) echo "Use an amd64 or arm64 Linux runner." >&2; exit 1 ;;
esac
root=$work/root
mkdir -p "$root"/{usr/bin,dev,proc,sys,tmp,var/tmp,etc,root,tools,packages/swarmready-tools/npm/retire-vm}
while read -r hash url; do
  file=$work/${url##*/}
  curl --retry 3 --fail --silent --show-error --location "$url" -o "$file"
  echo "$hash  $file" | sha256sum --check --status
  case "${url##*/}" in
    linux-image-*) dpkg-deb -x "$file" "$work/linux" ;;
    node-*) tar -xJf "$file" -C "$root/usr" --strip-components=1 --wildcards '*/bin/node' ;;
    *) dpkg-deb -x "$file" "$root" ;;
  esac
done < "$here/$arch.lock"

cp tools/git.ts "$root/tools/"
cp package.json "$root/"
cp -r packages/swarmready-tools/{package.json,dist} "$root/packages/swarmready-tools/"
cp "$here/../retire-smoke.ts" "$root/packages/swarmready-tools/npm/"
cp "$here/observe.ts" "$root/packages/swarmready-tools/npm/retire-vm/"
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
if node packages/swarmready-tools/npm/retire-smoke.ts strict </dev/null; then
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
accel=tcg
cpu=max
if [[ -r /dev/kvm && -w /dev/kvm ]]; then accel=kvm; cpu=host; fi
echo "Retirement guest $arch $accel"
time timeout 360 "$qemu" -machine "$machine" -accel "$accel" -cpu "$cpu" -m 2048 -smp 2 \
  -no-reboot -display none -serial stdio -monitor none -nic none \
  -drive file=disk,if=none,id=root,format=raw -device virtio-blk-pci,drive=root \
  -kernel "${kernel[0]}" -initrd initrd -append "console=$console quiet panic=-1" \
  </dev/null | tr -d '\r' | tee result
grep -qx RETIRE-STRICT-PASS result || { echo "Strict retirement failed. Inspect the guest console above." >&2; exit 1; }
