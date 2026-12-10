set -euo pipefail
. /etc/os-release
[[ "$ID" = ubuntu && "$VERSION_ID" = 24.04 || "$ID" = debian && "$VERSION_ID" = 12 ]]
[[ "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" -ge 3600 ]]
[[ "$(df -Pm / | awk 'END {print $4}')" -ge 10240 ]]
! id apxrdp >/dev/null 2>&1
[[ ! -e /home/apxrdp && ! -e /etc/xrdp/xrdp.ini && -z "$(ss -H -ltn 'sport = :3389')" ]]
[[ "${1:-}" = check ]] && exit 0
umask 077
IFS= read -r password
exec </dev/null
export DEBIAN_FRONTEND=noninteractive
trap 'systemctl stop xrdp.service >/dev/null 2>&1 || true' ERR
systemctl mask xrdp.service xrdp-sesman.service
apt-get -o Acquire::Retries=2 update
apt-get -y --no-install-recommends -o DPkg::Lock::Timeout=120 install xfce4 xrdp xorgxrdp dbus-x11 python3-minimal ssl-cert
usermod -aG ssl-cert xrdp
python3 - <<'PY'
from pathlib import Path
import re
def replace(path, section, key, value):
    p = Path(path)
    text = p.read_text()
    in_target = False
    seen = 0
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.strip().startswith('['):
            in_target = line.strip() == '[' + section + ']'
        if in_target and re.match(r'^\s*' + key + r'\s*=', line, re.I):
            lines[i] = key + '=' + value
            seen += 1
    if seen != 1:
        raise RuntimeError('xrdp configuration does not match the supported package')
    p.write_text('\n'.join(lines) + '\n')
replace('/etc/xrdp/xrdp.ini', 'Globals', 'port', 'tcp://127.0.0.1:3389')
replace('/etc/xrdp/xrdp.ini', 'Globals', 'security_layer', 'tls')
replace('/etc/xrdp/xrdp.ini', 'Globals', 'certificate', '/etc/xrdp/cert.pem')
replace('/etc/xrdp/xrdp.ini', 'Globals', 'key_file', '/etc/xrdp/key.pem')
replace('/etc/xrdp/sesman.ini', 'Security', 'AllowRootLogin', 'false')
PY
useradd -m -s /bin/bash apxrdp
printf 'apxrdp:%s\n' "$password" | chpasswd
unset password
printf '%s\n' 'exec startxfce4' > /home/apxrdp/.xsession
chown apxrdp:apxrdp /home/apxrdp/.xsession
chmod 0700 /home/apxrdp/.xsession
systemctl unmask xrdp.service xrdp-sesman.service
systemctl enable --now xrdp.service xrdp-sesman.service
if ! systemctl is-active --quiet xrdp.service || ! systemctl is-active --quiet xrdp-sesman.service ||
    [[ "$(ss -H -ltn 'sport = :3389' | awk '{print $4}')" != '127.0.0.1:3389' ]]; then
  systemctl stop xrdp.service
  exit 1
fi
# X.224 RDP negotiation followed by a real TLS handshake on the same socket.
python3 - <<'PY'
import socket
import ssl

def recv_exact(sock, length):
    data = bytearray()
    while len(data) < length:
        piece = sock.recv(length - len(data))
        if not piece:
            raise ValueError('Incomplete RDP response')
        data.extend(piece)
    return data

with socket.create_connection(('127.0.0.1', 3389), timeout=4) as s:
    s.sendall(bytes.fromhex('030000130ee000000000000100080001000000'))
    head = recv_exact(s, 4)
    size = int.from_bytes(head[2:], 'big')
    if head[:2] != b'\x03\x00' or size != 19:
        raise ValueError('Unexpected TPKT response')
    reply = recv_exact(s, size - 4)
    if reply[1] != 0xd0 or reply[7] != 2 or int.from_bytes(reply[11:15], 'little') != 1:
        raise ValueError('RDP TLS negotiation failed')
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    with ctx.wrap_socket(s) as stream:
        expected = ssl.PEM_cert_to_DER_cert(open('/etc/xrdp/cert.pem').read())
        actual = stream.getpeercert(binary_form=True)
        if actual != expected:
            raise ValueError('RDP certificate mismatch')
PY
