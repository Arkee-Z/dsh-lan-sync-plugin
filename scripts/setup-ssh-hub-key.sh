#!/bin/sh
# Run on a client host (macOS/Linux; Windows clients can use the generated
# ~/.ssh/id_ed25519_dsh_hub directly).
#
# Creates an unencrypted dedicated SSH key for the DSH SSH backup hub and
# prints the public key to authorize on the hub.
#
# Usage:
#   sh scripts/setup-ssh-hub-key.sh [key-path]
# Default key path: ~/.ssh/id_ed25519_dsh_hub
set -eu

KEY="${1:-$HOME/.ssh/id_ed25519_dsh_hub}"
KEY_DIR="$(dirname "$KEY")"

if [ ! -f "$KEY" ]; then
  mkdir -p "$KEY_DIR"
  chmod 700 "$KEY_DIR"
  ssh-keygen -t ed25519 -f "$KEY" -N "" -C "dsh-lan-sync-hub@$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo client)"
fi

echo "Key: $KEY"
echo "Add the following line to the hub user's ~/.ssh/authorized_keys (for example backup@hub):"
echo
cat "$KEY.pub"
