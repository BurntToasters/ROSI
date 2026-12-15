#!/bin/sh
# Wait for the old process to exit before asking LaunchServices to reopen the
# bundle without -n. Bounded so a hung process never triggers a second launch.
pid=$1
bundle=$2
shift 2

attempt=0
while kill -0 "$pid" 2>/dev/null; do
    attempt=$((attempt + 1))
    if [ "$attempt" -gt 300 ]; then
        exit 1
    fi
    /bin/sleep 0.1
done

exec /usr/bin/open -g "$bundle" --args "$@"
