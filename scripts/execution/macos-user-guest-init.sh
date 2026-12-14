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
/bin/busybox mkdir -p /newroot/run/systemd/system/sockets.target.wants
for name in macos_user_guest_activation.py macos_user_guest_handoff.py macos_user_guest_session.py crabot-mac-guest-vsock.socket crabot-mac-guest-vsock@.service; do
    test -f "/crabot-guest/$name"
    /bin/busybox cp "/crabot-guest/$name" "/newroot/run/crabot-mac-guest/init/$name"
    /bin/busybox chmod 0644 "/newroot/run/crabot-mac-guest/init/$name"
done
for name in crabot-mac-guest-vsock.socket crabot-mac-guest-vsock@.service; do
    test ! -e "/newroot/run/systemd/system/$name"
    /bin/busybox cp "/crabot-guest/$name" "/newroot/run/systemd/system/$name"
    /bin/busybox chmod 0644 "/newroot/run/systemd/system/$name"
done
/bin/busybox ln -s ../crabot-mac-guest-vsock.socket /newroot/run/systemd/system/sockets.target.wants/crabot-mac-guest-vsock.socket
