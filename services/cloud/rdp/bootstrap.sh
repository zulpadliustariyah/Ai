#!/bin/bash
# Only for a fresh APXID Ubuntu 24.04 VPS. Template placeholders carry base64 data.
set -euo pipefail
umask 077
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = 24.04 ] && [ "$(dpkg --print-architecture)" = amd64 ] || exit 10
[ "$(id -u)" = 0 ] || exit 11

exec 9>/run/apx-rdp-install.lock
flock -n 9 || exit 12
export DEBIAN_FRONTEND=noninteractive
# Prevent package post-install from opening the default public RDP listener.
systemctl mask xrdp.service xrdp-sesman.service
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update
apt-get -y --no-install-recommends -o Acquire::Retries=3 -o DPkg::Lock::Timeout=120 install \
  xfce4 xrdp xorgxrdp xserver-xorg-core dbus-x11 openssh-server openssl python3-minimal iproute2

data() { printf '%s' "$1" | base64 -d; }
ensure_user() {
  if ! id "$1" >/dev/null 2>&1; then
    useradd -m -s /bin/sh "$1"
  fi
}
ensure_user apxrdp
ensure_user apx-health
{ printf 'apxrdp:'; data '@@PASSWORD_HASH@@'; printf '\n'; } | chpasswd -e
usermod -p '*' apx-health

sudo_group="$(getent group sudo | cut -d: -f1)"
if [ -n "$sudo_group" ]; then
  for user in apxrdp apx-health; do
    if id -nG "$user" | tr ' ' '\n' | grep -qx sudo; then exit 13; fi
  done
fi

install -d -m 0700 -o apxrdp -g apxrdp /home/apxrdp/.ssh
install -d -m 0700 -o apx-health -g apx-health /home/apx-health/.ssh
{ printf '%s ' 'restrict,port-forwarding,permitopen="127.0.0.1:3389",command="/bin/false"'; data '@@BUYER_KEY@@'; printf '\n'; } > /home/apxrdp/.ssh/authorized_keys
{ printf '%s ' 'restrict,command="/usr/local/sbin/apx-rdp-health"'; data '@@HEALTH_PUB@@'; printf '\n'; } > /home/apx-health/.ssh/authorized_keys
printf '%s\n' 'exec startxfce4' > /home/apxrdp/.xsession
chown apxrdp:apxrdp /home/apxrdp/.ssh/authorized_keys /home/apxrdp/.xsession
chown apx-health:apx-health /home/apx-health/.ssh/authorized_keys
chmod 0600 /home/apxrdp/.ssh/authorized_keys /home/apx-health/.ssh/authorized_keys
chmod 0700 /home/apxrdp/.xsession

# Seed a single bottom taskbar for new profiles. The customer can change it in Xfce.
panel_dir=/home/apxrdp/.config/xfce4/xfconf/xfce-perchannel-xml
install -d -m 0700 -o apxrdp -g apxrdp /home/apxrdp/.config /home/apxrdp/.config/xfce4 \
  /home/apxrdp/.config/xfce4/xfconf "$panel_dir"
if [ ! -e "$panel_dir/xfce4-panel.xml" ]; then
  python3 - "$panel_dir/xfce4-panel.xml" <<'PANEL'
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

stock = Path('/etc/xdg/xfce4/panel/default.xml')
config_version = '2'
if stock.is_file():
    version = ET.parse(stock).find("./property[@name='configver']")
    if version is not None and version.get('value', '').isdigit():
        config_version = version.get('value')
root = ET.Element('channel', name='xfce4-panel', version='1.0')

def prop(parent, name, kind, value=None):
    attrs = {'name': name, 'type': kind}
    if value is not None:
        attrs['value'] = value
    return ET.SubElement(parent, 'property', attrs)

prop(root, 'configver', 'int', config_version)
panels = prop(root, 'panels', 'array')
ET.SubElement(panels, 'value', type='int', value='1')
panel = prop(panels, 'panel-1', 'empty')
prop(panel, 'position', 'string', 'p=10;x=0;y=0')
prop(panel, 'length', 'uint', '100')
prop(panel, 'size', 'uint', '43')
prop(panel, 'position-locked', 'bool', 'true')
items = prop(panel, 'plugin-ids', 'array')
plugins = prop(root, 'plugins', 'empty')
for i, name in enumerate(('applicationsmenu', 'tasklist', 'separator', 'systray', 'clock', 'showdesktop'), 1):
    ET.SubElement(items, 'value', type='int', value=str(i))
    item = prop(plugins, 'plugin-' + str(i), 'string', name)
    if name == 'separator':
        prop(item, 'expand', 'bool', 'true')
        prop(item, 'style', 'uint', '0')
ET.ElementTree(root).write(sys.argv[1], encoding='utf-8', xml_declaration=True)
PANEL
  chown apxrdp:apxrdp "$panel_dir/xfce4-panel.xml"
fi

data '@@HOST_KEY@@' > /etc/ssh/ssh_host_ed25519_key
data '@@HOST_PUB@@' > /etc/ssh/ssh_host_ed25519_key.pub
chmod 0600 /etc/ssh/ssh_host_ed25519_key
chmod 0644 /etc/ssh/ssh_host_ed25519_key.pub
install -d -m 0755 /etc/ssh/sshd_config.d /run/sshd
cat > /etc/ssh/sshd_config.d/00-apxid-rdp.conf <<'SSHD'
HostKey /etc/ssh/ssh_host_ed25519_key
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PermitEmptyPasswords no
AllowUsers apxrdp apx-health
AllowTcpForwarding local
GatewayPorts no
X11Forwarding no
AllowAgentForwarding no
SSHD
/usr/sbin/sshd -t
sshd_effective="$(/usr/sbin/sshd -T -C user=apxrdp,addr=127.0.0.1,host=localhost)"
grep -qx 'passwordauthentication no' <<< "$sshd_effective"

openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 397 \
  -subj '/CN=APXID Remote Desktop' -keyout /etc/xrdp/apx-key.pem -out /etc/xrdp/apx-cert.pem 2>/dev/null
chown root:xrdp /etc/xrdp/apx-key.pem
chmod 0640 /etc/xrdp/apx-key.pem
chmod 0644 /etc/xrdp/apx-cert.pem
python3 - <<'PY'
from pathlib import Path

path = Path('/etc/xrdp/xrdp.ini')
substitutions = {
    'port': 'tcp://127.0.0.1:3389',
    'security_layer': 'tls',
    'certificate': '/etc/xrdp/apx-cert.pem',
    'key_file': '/etc/xrdp/apx-key.pem',
    'ssl_protocols': 'TLSv1.2, TLSv1.3',
}
lines = path.read_text().splitlines()
section = None
seen = set()
for i, line in enumerate(lines):
    stripped = line.strip()
    if stripped.startswith('['):
        section = stripped.lower()
    if section != '[globals]' or not stripped or stripped[0] in ';#':
        continue
    name = stripped.partition('=')[0].strip()
    if name in substitutions:
        if name in seen:
            raise RuntimeError('Duplicate xrdp option: ' + name)
        lines[i] = f'{name}={substitutions[name]}'
        seen.add(name)
if seen != set(substitutions):
    raise RuntimeError('Missing xrdp globals: ' + ', '.join(sorted(set(substitutions) - seen)))
path.write_text('\n'.join(lines) + '\n')
PY

cat > /usr/local/sbin/apx-rdp-health <<'HEALTH'
#!/bin/sh
set -eu
systemctl is-active --quiet xrdp.service
systemctl is-active --quiet xrdp-sesman.service
[ "$(ss -H -ltn 'sport = :3389' | awk '{print $4}')" = '127.0.0.1:3389' ]
# X.224 RDP negotiation followed by a real TLS handshake on the same socket.
python3 - <<'PY'
import hashlib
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
        expected = ssl.PEM_cert_to_DER_cert(open('/etc/xrdp/apx-cert.pem').read())
        actual = stream.getpeercert(binary_form=True)
        if actual != expected:
            raise ValueError('RDP certificate mismatch')
        print('APXID-RDP-READY ' + hashlib.sha256(actual).hexdigest())
PY
HEALTH
chmod 0755 /usr/local/sbin/apx-rdp-health

systemctl restart ssh.service
systemctl unmask xrdp.service xrdp-sesman.service
systemctl enable --now xrdp.service xrdp-sesman.service
# The script is normally delivered here by Civo; remove local bootstrap material.
rm -f /usr/local/bin/civo-user-init-script
