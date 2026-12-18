#!/usr/bin/env bash
set -eu
umask 077
cd "$(dirname "$0")"
if systemctl --user is-active --quiet opencode-observer.service; then echo "Observer already active"; exit 0; fi
export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"
node -v
npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=20000
node --test ./*.test.js
dest="$HOME/.config/opencode/plugins/opencode-observer"
state="$HOME/.local/state/opencode-observer"
unit="$HOME/.config/systemd/user/opencode-observer.service"
test ! -e "$dest" && test ! -e "$unit" && test ! -e "$state" || exit 12
if ss -ltn | grep -q ':8790 '; then exit 13; fi
mkdir -p "$HOME/.config/opencode/plugins" "$state"
stage=$(mktemp -d "$HOME/.config/opencode/observer-stage.XXXXXXXX")
cp -r ./*.js package.json package-lock.json node_modules "$stage/"
openssl rand -hex 32 > "$state/management.key"
printf 'OBSERVER_TOKEN=%s\n' "$(openssl rand -hex 32)" > "$state/credentials"
cat > "$unit" <<UNIT
[Unit]
Description=OpenCode Observer metrics and knowledge review
[Service]
EnvironmentFile=$state/credentials
ExecStart=$HOME/.nvm/versions/node/v24.21.0/bin/node $dest/server.js
UMask=0077
NoNewPrivileges=yes
Restart=on-failure
RestartSec=10
[Install]
WantedBy=default.target
UNIT
mv -T "$stage" "$dest"
systemctl --user daemon-reload
systemctl --user enable --now opencode-observer.service
systemctl --user is-active opencode-observer.service
sha256sum "$dest/index.js"
stat -c "%a %n" "$state" "$state/credentials"
