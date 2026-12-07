#!/bin/sh
set -eu

# Keep the private JSON stream separate from diagnostics of D-Bus-activated services.
exec 3>&1
export CHANNEL_DESKTOP_PROTOCOL_FD=3
exec 1>&2
exec dbus-run-session -- xvfb-run --auto-servernum '--server-args=-screen 0 1280x800x24 -nolisten tcp -noreset' python3 -m desktop_agent.main "$@"
