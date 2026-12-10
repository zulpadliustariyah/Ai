set -euo pipefail
. /etc/os-release
[[ "$ID" = ubuntu && "$VERSION_ID" = 24.04 || "$ID" = debian && "$VERSION_ID" = 12 ]]
[[ "$(uname -m)" = x86_64 || "$(uname -m)" = aarch64 ]]
[[ "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" -ge 1800 ]]
[[ "$(df -Pm /home | awk 'END {print $4}')" -ge 5120 ]]
! id apx-hermes >/dev/null 2>&1
[[ ! -e /home/apx-hermes ]]
[[ "${1:-}" = check ]] && exit 0
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=2 update
apt-get -y --no-install-recommends -o DPkg::Lock::Timeout=120 install ca-certificates curl git libatomic1
useradd -m -s /bin/bash apx-hermes
passwd -l apx-hermes >/dev/null
installer="$(mktemp)"
trap 'rm -f "$installer"' EXIT
curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 https://hermesagent.com/install.sh -o "$installer"
# Pass the downloaded script to the unprivileged user without making it writable.
runuser -u apx-hermes -- env HOME=/home/apx-hermes bash -s -- --non-interactive --no-gateway-service --skip-browser --skip-computer-use < "$installer"
runuser -u apx-hermes -- env HOME=/home/apx-hermes /home/apx-hermes/.local/bin/hermes --version
