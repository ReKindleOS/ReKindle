#!/usr/bin/env bash
# Save the beta-gate passphrase once, so `npm run deploy:beta` works from IDE
# tasks that do not inherit an interactive shell export. The file is private
# (0600) and is read by scripts/build-beta-gate.js.
set -eu

file="${BETA_GATE_PASSPHRASE_FILE:-$HOME/.rekindle-beta-passphrase}"

if [ -n "${BETA_GATE_PASSPHRASE:-}" ]; then
    pass="$BETA_GATE_PASSPHRASE"
elif [ -t 0 ]; then
    printf 'Beta passphrase: ' >&2
    IFS= read -rs pass
    printf '\n' >&2
else
    printf 'No terminal to prompt on. Run this command from a terminal, or set BETA_GATE_PASSPHRASE.\n' >&2
    exit 1
fi

if [ "${#pass}" -lt 8 ]; then
    printf 'Passphrase must be at least 8 characters.\n' >&2
    exit 1
fi

umask 077
printf '%s\n' "$pass" > "$file"
chmod 600 "$file"
printf 'Saved %s (mode 600). `npm run deploy:beta` will use it.\n' "$file" >&2
