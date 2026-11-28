#!/usr/bin/env bash
# Build the Windows exe on malamute and publish it there (malamute WSL ~/opm-pdf-editor/downloads,
# served by its Bun server for /download and the in-app updater), driven from this dev machine.
#
# Ships the current working tree's tracked files (committed + uncommitted edits; NOT untracked files)
# as a git bundle over ssh, checks it out detached in malamute's checkout, then runs
# `bun run tauri:build:win` there. Nothing is pushed to GitHub.
#
# Env: MALAMUTE_HOST (default malamute), MALAMUTE_USER (dudubs), MALAMUTE_REPO (/home/dudubs/opm-pdf-editor),
#      BUNDLE=nsis to also build the installer.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${MALAMUTE_HOST:-malamute}"
USER_="${MALAMUTE_USER:-dudubs}"
REPO="${MALAMUTE_REPO:-/home/dudubs/opm-pdf-editor}"

# Windows OpenSSH lands in cmd.exe, so the WSL script goes in on stdin (no cmd quoting).
remote() { ssh -o BatchMode=yes -l "$USER_" "$HOST" "wsl -- bash -ls" 2> >(grep -v '^\*\*\|fstab' >&2); }

untracked="$(git ls-files --others --exclude-standard)"
if [[ -n "$untracked" ]]; then
  echo "warning: untracked files are NOT deployed:" >&2
  sed 's/^/  /' <<<"$untracked" >&2
fi

sha="$(git stash create "deploy $(date -Is)")"
if [[ -n "$sha" ]]; then echo "==> Deploying working tree (uncommitted edits included) as $sha"
else sha="$(git rev-parse HEAD)"; echo "==> Deploying HEAD $sha"; fi

# Only send what malamute is missing.
excl=()
for c in $(echo "cd $REPO && git rev-parse HEAD main origin/main 2>/dev/null" | remote | tr -d '\r'); do
  git cat-file -e "$c^{commit}" 2>/dev/null && excl+=("^$c")
done
git update-ref refs/deploy/tmp "$sha"
trap 'git update-ref -d refs/deploy/tmp' EXIT
tmp="$(mktemp)"; trap 'git update-ref -d refs/deploy/tmp; rm -f "$tmp"' EXIT
git bundle create -q "$tmp" refs/deploy/tmp "${excl[@]}" 2>/dev/null || git bundle create -q "$tmp" refs/deploy/tmp
echo "==> Sending bundle ($(du -h "$tmp" | cut -f1)) to $HOST"
ssh -o BatchMode=yes -l "$USER_" "$HOST" "wsl -- bash -c \"cat > /tmp/opm-deploy.bundle\"" <"$tmp" 2>/dev/null

remote <<EOF
set -e
cd "$REPO"
git bundle verify -q /tmp/opm-deploy.bundle
git fetch -q /tmp/opm-deploy.bundle refs/deploy/tmp
git -c advice.detachedHead=false checkout -q -f --detach $sha
export PATH="\$HOME/.bun/bin:\$PATH"
# </dev/null: this script arrives on stdin, and powershell.exe would swallow the rest of it.
bun install --frozen-lockfile >/dev/null </dev/null
BUNDLE=${BUNDLE:-none} bun run tauri:build:win </dev/null
echo; echo "Deployed: \$(git log --oneline -1)"; sha256sum downloads/opm-pdf-editor.exe
# The LAN update server (systemd user unit, UPDATES_ONLY=1 src/server.ts) runs from this checkout.
systemctl --user restart opm-update-server 2>/dev/null && sleep 1 || true
curl -fsS --max-time 2 http://127.0.0.1:3000/api/app-version && echo || echo "warning: no server on malamute :3000, so the updater and /download will not see it"
EOF
