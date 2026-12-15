# Sourced only by the release's measured /init, after mounting /newroot and its fresh /run.
# PID 1 will exec systemd and keep its socket open before ordinary work becomes possible.
test "$$" = 1
/bin/busybox grep -Eq '(^| )crabot[.]mac_guest=1( |$)' /proc/cmdline
/bin/busybox grep -Eq ' /newroot/run [^ ]+( [^ ]+)* - tmpfs ' /proc/self/mountinfo
test -f /newroot/usr/lib/systemd/systemd
test ! -e /newroot/run/crabot-mac-guest
/bin/busybox mkdir -m 0711 /newroot/run/crabot-mac-guest
/bin/busybox mkdir -m 0755 /newroot/run/crabot-mac-guest/init
/bin/busybox mkdir -m 0700 /newroot/run/crabot-mac-guest/ingress
/bin/busybox mkdir -m 0755 /newroot/run/crabot-mac-guest/work
/bin/busybox mkdir -p /newroot/run/systemd/system/sockets.target.wants /newroot/run/systemd/system/multi-user.target.wants
for name in macos_user_guest_activation.py macos_user_guest_handoff.py macos_user_guest_session.py \
    macos_user_guest_boot.py macos_user_guest_source.py macos_user_guest_account.py \
    macos_user_guest_first_boot.py macos_user_guest_prepare.py core-release.sha256 \
    crabot-mac-guest-vsock.socket crabot-mac-guest-vsock@.service crabot-mac-guest-prepare.service; do
    test -f "/crabot-guest/$name"
    /bin/busybox cp "/crabot-guest/$name" "/newroot/run/crabot-mac-guest/init/$name"
    /bin/busybox chmod 0644 "/newroot/run/crabot-mac-guest/init/$name"
done
# Establish the original identity before systemd can generate its own machine ID.
test -d /newroot/proc
test ! -L /newroot/proc
/bin/busybox mount -t proc -o nosuid,nodev,noexec proc /newroot/proc
/bin/busybox chroot /newroot /usr/bin/python3 -I -S -B /run/crabot-mac-guest/init/macos_user_guest_boot.py machine
/bin/busybox umount /newroot/proc
for name in crabot-mac-guest-vsock.socket crabot-mac-guest-vsock@.service crabot-mac-guest-prepare.service; do
    test ! -e "/newroot/run/systemd/system/$name"
    /bin/busybox cp "/crabot-guest/$name" "/newroot/run/systemd/system/$name"
    /bin/busybox chmod 0644 "/newroot/run/systemd/system/$name"
done
/bin/busybox ln -s ../crabot-mac-guest-vsock.socket /newroot/run/systemd/system/sockets.target.wants/crabot-mac-guest-vsock.socket
/bin/busybox ln -s ../crabot-mac-guest-prepare.service /newroot/run/systemd/system/multi-user.target.wants/crabot-mac-guest-prepare.service
