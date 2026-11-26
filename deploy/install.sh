#!/usr/bin/env bash
# Run as root on the server after copying the repo to /opt/fourthcam.
set -euo pipefail
APP=/opt/fourthcam
[ -f "$APP/server/server.js" ] || { echo "Copy the repo to $APP first."; exit 1; }
command -v node >/dev/null || { echo "Install Node.js 20+ first."; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' || { echo "Node.js 20+ required."; exit 1; }

id fourthcam >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin fourthcam
if [ -e /data ] && [ "$(stat -c %U /data)" != fourthcam ]; then
  echo "/data already exists and is owned by $(stat -c %U /data). Move it or chown it to fourthcam, then re-run."; exit 1
fi
install -d -m 700 -o fourthcam -g fourthcam /data

(cd "$APP/server" && npm ci --omit=dev --no-audit --no-fund)

if [ ! -f /etc/fourthcam.env ]; then
  ( umask 077; printf 'DATA_DIR=/data\nPORT=8787\nHOST=127.0.0.1\nADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" > /etc/fourthcam.env )
  echo "Created /etc/fourthcam.env with a new ADMIN_TOKEN."
fi

install -m 644 "$APP/deploy/fourthcam.service" /etc/systemd/system/fourthcam.service
systemctl daemon-reload
systemctl enable fourthcam >/dev/null
systemctl restart fourthcam
sleep 1
systemctl --no-pager --lines=5 status fourthcam
curl -fsS -o /dev/null -w 'local check: HTTP %{http_code}\n' http://127.0.0.1:8787/r
