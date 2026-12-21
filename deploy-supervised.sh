#!/usr/bin/env bash
# Run from a private, fresh staging directory on the existing Observer host.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"
live="$HOME/.config/opencode/plugins/opencode-observer"
state="$HOME/.local/state/opencode-observer"
unit=opencode-observer.service
test -d "$live/node_modules" && test -f "$state/credentials" || exit 2
test "$PWD" != "$live"
cmp <(tr -d '\r' <package.json) <(tr -d '\r' <"$live/package.json")
if [[ ! -e "$state/management.key" ]]; then ( set -C; openssl rand -hex 32 > "$state/management.key" ); fi
ln -sfn "$live/node_modules" node_modules
node --test ./*.test.js
node --check server.js
backup=$(mktemp -d "$state/before-upgrade.XXXXXXXX")
printf 'Backup: %s\n' "$backup"
files=(*.js)
for f in "${files[@]}"; do
  if [[ -f "$live/$f" ]]; then cp -p "$live/$f" "$backup/"; fi
done
restore() {
  trap - ERR
  for f in "${files[@]}"; do
    if [[ -f "$backup/$f" ]]; then cp -p "$backup/$f" "$live/$f"; else rm -f "$live/$f"; fi
  done
  systemctl --user restart "$unit"
  echo "Restored previous service files" >&2
  exit 1
}
trap restore ERR
for f in "${files[@]}"; do
  if ! cmp -s "$f" "$live/$f"; then
    install -m600 "$f" "$live/.$f.new"
    mv -f "$live/.$f.new" "$live/$f"
  fi
done
systemctl --user restart "$unit"
# Use systemd's normal startup checks; no credential is passed on the command line.
node --input-type=module <<'JS'
import {readFileSync} from "node:fs"
import {networkInterfaces} from "node:os"
import {setTimeout as delay} from "node:timers/promises"
const token=readFileSync(process.env.HOME+"/.local/state/opencode-observer/credentials","utf8").match(/^OBSERVER_TOKEN=([\w-]+)$/m)?.[1]
if(!token) throw Error("missing credential")
await delay(1500)
for(const endpoint of ["activity","overview"]){
  const bind=process.env.OBSERVER_BIND || networkInterfaces().tailscale0?.find(i=>i.family==="IPv4")?.address || "127.0.0.1"
  const url="http://"+bind+":8790/v1/"+endpoint
  const request=headers=>fetch(url,{headers,redirect:"error",signal:AbortSignal.timeout(5000)})
  if ((await request({})).status!==401) throw Error("auth check failed")
  const response=await request({Authorization:"Bearer "+token})
  if (!response.ok) throw Error("backend failed: "+response.status)
  const data=await response.json()
  if(endpoint==="activity") console.log("Sessions:",data.sessions.length)
  else {
    if (!data.agents.some(a=>Array.isArray(a.files) && a.files.some(f=>f.path==="MEMORY.md"))) throw Error("inventory unavailable")
    console.log("Agents:",data.agents.length,"Reviews:",data.reviews.length,"Changes:",data.history.length)
  }
}
JS
systemctl --user is-active "$unit"
trap - ERR