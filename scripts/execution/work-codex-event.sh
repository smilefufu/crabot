#!/bin/sh
set -eu

event_file=/run/crabot-worker/.codex/events-cli.jsonl
[ "${CRABOT_CLI_EVENTS_FILE:-}" = "$event_file" ] || exit 1
[ "$#" -eq 1 ] || exit 2
case "$1" in
    permission_request|stop) ;;
    *) exit 2 ;;
esac

# The host only needs to observe an event of this kind. Drain Codex's input without storing it.
/bin/cat >/dev/null
umask 077
at=$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"ts":"%s","kind":"%s","source":"crabot_managed_codex_hook","raw":null}\n' "$at" "$1" >> "$event_file"
