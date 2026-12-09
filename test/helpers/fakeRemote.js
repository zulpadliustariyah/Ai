'use strict';

class FakeRemote {
  constructor() {
    this.cmds = []; this.vfs = {}; this.rules = []; this.writes = [];
    this.sudo = false; this.hostFp = 'SHA256:fake'; this.newHost = true; this.closed = false; this.state = {};
  }
  on(re, res) { this.rules.unshift({ re, res }); return this; }
  async run(cmd, opts = {}) {
    this.cmds.push({ cmd, stdin: opts.stdin });
    for (const r of this.rules) {
      if (r.re.test(cmd)) return typeof r.res === 'function' ? r.res(cmd, opts, this) : r.res;
    }
    return { code: 0, stdout: '', stderr: '' };
  }
  async readFile(p) { if (!(p in this.vfs)) throw new Error('no file ' + p); return this.vfs[p]; }
  async writeFile(p, c) { this.vfs[p] = c; this.writes.push(p); }
  async exists(p) { return p in this.vfs; }
  async backup(p) { if (!(p in this.vfs)) return null; const b = `${p}.uc-bak-TEST`; this.vfs[b] = this.vfs[p]; return b; }
  close() { this.closed = true; }
  allCmdText() { return this.cmds.map(c => c.cmd).join('\n'); }
}

const WINGS_SAMPLE = `debug: false
uuid: 11111111-2222-3333-4444-555555555555
token_id: abcDEF123
token: SECRETNODETOKEN
api:
  host: 0.0.0.0
  port: 443
  ssl:
    enabled: true
    cert: /etc/letsencrypt/live/node.example.com/fullchain.pem
    key: /etc/letsencrypt/live/node.example.com/privkey.pem
  upload_limit: 100
system:
  root_directory: /var/lib/pterodactyl
  sftp:
    bind_port: 2022
allowed_mounts: []
remote: 'https://panel.example.com'
`;

function probeKv(over = {}) {
  const kv = {
    os_id: 'ubuntu', os_ver: '24.04', os_name: 'Ubuntu 24.04.1 LTS', arch: 'x86_64', kernel: '6.8.0-45-generic', virt: 'kvm',
    cpu: '4', ram_mb: '8000', disk_gb: '80', docker_bin: '', docker_active: 'inactive', docker_snap: 'no', wings_bin: 'no',
    wings_active: 'inactive', wings_cfg: 'no', nginx_bin: '', nginx_active: 'inactive', ipv6: 'yes', ip6: '2a01:db8::5 ',
    cert_exists: 'no', listen: '0.0.0.0:22|users:(("sshd",pid=1,fd=3));', curl_bin: '/usr/bin/curl', gh: '200', dl: '200', panel: '200', ...over,
  };
  return Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('\n');
}

// VPS tiruan bahagia: semua perintah sukses; sertifikat terbit saat certbot dipanggil.
function happyVps(over = {}) {
  const f = new FakeRemote();
  f.vfs = {};
  f.on(/command -v docker/, { code: 0, stdout: 'bin=/usr/bin/docker\nversion=Docker version 27.1.1\nactive=active\nenabled=enabled\nsnap=no\ninfo=ok\nrunning=2\nnetwork=1', stderr: '' });
  f.on(/head -c4/, { code: 0, stdout: 'OK\n', stderr: '' });
  f.on(/ version 2>&1 \| head/, { code: 0, stdout: 'wings v1.13.0\n', stderr: '' });
  f.on(/' configure --panel-url/, (cmd, opts, self) => { self.vfs['/etc/pterodactyl/config.yml'] = WINGS_SAMPLE; return { code: 0, stdout: 'Successfully configured wings.', stderr: '' }; });
  f.on(/certbot certonly/, (cmd, o, self) => { self.state.certIssued = true; return { code: 0, stdout: 'Successfully received certificate', stderr: '' }; });
  f.on(/exists=/, (cmd, o, self) => ({ code: 0, stdout: self.state.certIssued
    ? 'exists=yes\nnotAfter=Feb 1 00:00:00 2027 GMT\ndays=89\nissuer=O = Let\'s Encrypt\nsan=DNS:node.example.com \ntimer=active'
    : 'exists=no\ntimer=active', stderr: '' }));
  f.on(/sites-enabled \]/, { code: 0, stdout: 'sites\n', stderr: '' });
  f.on(/if_inet6/, { code: 0, stdout: 'yes\n', stderr: '' });
  f.on(/nginx -t/, { code: 0, stdout: 'syntax is ok', stderr: '' });
  f.on(/ufw status/, { code: 0, stdout: 'Status: inactive', stderr: '' });
  f.on(/seq 1 45/, { code: 0, stdout: 'UP\n', stderr: '' });
  f.on(/docker=\$\(systemctl is-active docker\)/, { code: 0, stdout: 'docker=active\nwings=active\nnginx=active', stderr: '' });
  f.on(/-w '%\{http_code\}' (http|https):\/\/127/, { code: 0, stdout: '401', stderr: '' });
  f.on(/grep -iE 'level=/, { code: 0, stdout: '', stderr: '' });
  f.on(/os_id=/, () => ({ code: 0, stdout: probeKv(over.probe), stderr: '' }));
  return f;
}

module.exports = { FakeRemote, happyVps, probeKv, WINGS_SAMPLE };
