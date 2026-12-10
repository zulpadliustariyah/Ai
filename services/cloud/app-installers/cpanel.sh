set -euo pipefail
. /etc/os-release
[[ "$ID" = almalinux && "$VERSION_ID" = 9* && "$(uname -m)" = x86_64 ]]
[[ "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" -ge 3600 ]]
[[ "$(df -Pm /usr/local | awk 'END {print $4}')" -ge 40960 ]]
[[ ! -e /usr/local/cpanel && ! -e /var/www/pterodactyl && ! -e /var/lib/mysql ]]
for p in 80 443 2087; do [[ -z "$(ss -H -ltn "sport = :$p")" ]]; done
[[ "$(hostname -f)" = "$2" ]]
[[ "$1" = check ]] && exit 0
umask 077
installer="$(mktemp /root/.apx-cpanel.XXXXXX)"
trap 'rm -f "$installer"' EXIT
curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 https://securedownloads.cpanel.net/latest -o "$installer"
sh "$installer" </dev/null
test -x /usr/local/cpanel/cpanel
systemctl is-active --quiet cpanel.service
[[ -n "$(ss -H -ltn 'sport = :2087')" ]]
