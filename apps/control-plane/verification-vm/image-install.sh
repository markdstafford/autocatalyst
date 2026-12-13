#!/bin/sh
# Install into a mounted, operator-prepared Ubuntu 24.04 ARM64 root image.
# Run as root on an offline image builder, not from a candidate repository.
set -eu
test "$#" = 1
root=$(realpath -e -- "$1")
test "$root" != /
mountpoint -q -- "$root"
test "$(id -u)" = 0
test -d "$root/etc/systemd/system"
test -x "$root/usr/bin/python3"
test -x "$root/usr/bin/git"
test -x "$root/usr/bin/systemd-run"
grep -qx 'VERSION_ID="24.04"' "$root/etc/os-release"
if grep -q '^[^:]*:[^:]*:61120:' "$root/etc/passwd" "$root/etc/group"; then
  echo 'Reserved verification UID/GID already exists' >&2
  exit 1
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
printf '%s\n' 'ac-verify:x:61120:61120:Verification payload:/nonexistent:/usr/sbin/nologin' >> "$root/etc/passwd"
printf '%s\n' 'ac-verify:x:61120:' >> "$root/etc/group"
install -d -m 0755 "$root/usr/local/libexec" "$root/var/lib/autocatalyst-verification" \
  "$root/etc/systemd/system/multi-user.target.wants"
install -m 0755 "$here/supervisor.py" "$root/usr/local/libexec/autocatalyst-verification"
install -m 0644 "$here/verification.service" "$root/etc/systemd/system/autocatalyst-verification.service"
ln -s ../autocatalyst-verification.service "$root/etc/systemd/system/multi-user.target.wants/autocatalyst-verification.service"
ln -sf /dev/null "$root/etc/systemd/system/serial-getty@hvc0.service"
