'use strict';

// docker_manager: cek & instal Docker dari sumber resmi (get.docker.com → repositori resmi Docker).
const { StepError } = require('./errors');
const { scrub, trimTail, kvParse } = require('./shell');

const APT_WAIT = `timeout 300 bash -c 'while fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1; do sleep 3; done'`;

async function status(remote) {
  const r = await remote.run([
    'echo "bin=$(command -v docker || true)"',
    'echo "version=$(docker --version 2>/dev/null | head -1)"',
    'echo "active=$(systemctl is-active docker 2>/dev/null || true)"',
    'echo "enabled=$(systemctl is-enabled docker 2>/dev/null || true)"',
    'echo "snap=$(snap list docker >/dev/null 2>&1 && echo yes || echo no)"',
    'echo "info=$(docker info >/dev/null 2>&1 && echo ok || echo fail)"',
    'echo "running=$(docker ps -q 2>/dev/null | wc -l)"',
    'echo "network=$(docker network ls --format {{.Name}} 2>/dev/null | grep -c pterodactyl || true)"',
  ].join('; '));
  const kv = kvParse(r.stdout);
  return {
    installed: Boolean(kv.bin), version: kv.version || '', active: kv.active === 'active', enabled: kv.enabled === 'enabled',
    snap: kv.snap === 'yes', infoOk: kv.info === 'ok', running: parseInt(kv.running || '0', 10) || 0, ptNetwork: parseInt(kv.network || '0', 10) > 0,
  };
}

// Mengembalikan { skipped, note }. Tidak pernah menghapus/mereset Docker yang sudah ada.
async function ensure(remote) {
  const st = await status(remote);
  if (st.snap) {
    throw new StepError('Docker terpasang via snap — tidak kompatibel dengan Wings.', {
      fix: 'Hapus Docker snap secara manual (sudo snap remove docker) lalu jalankan ulang. Pastikan tidak ada container penting sebelum menghapus.',
    });
  }
  if (st.installed && st.active && st.infoOk) {
    return { skipped: true, note: `Docker sudah berjalan (${st.version.replace(/^Docker version\s*/, '')})` };
  }
  if (!st.installed) {
    await remote.run(APT_WAIT, { timeoutMs: 330000 });
    const r = await remote.run('curl -fsSL https://get.docker.com -o /tmp/uc-get-docker.sh && CHANNEL=stable sh /tmp/uc-get-docker.sh; rc=$?; rm -f /tmp/uc-get-docker.sh; exit $rc', { timeoutMs: 20 * 60 * 1000 });
    if (r.code !== 0) {
      throw new StepError('Instalasi Docker gagal.', {
        detail: scrub(trimTail(r.stderr || r.stdout, 500)),
        fix: 'Pastikan VPS dapat mengakses get.docker.com & download.docker.com, tidak ada proses apt/dpkg lain yang berjalan, lalu coba lagi.',
      });
    }
  }
  const e = await remote.run('systemctl enable --now docker', { timeoutMs: 120000 });
  if (e.code !== 0) {
    throw new StepError('Service Docker tidak bisa dijalankan.', { detail: scrub(trimTail(e.stderr, 400)), fix: 'Lihat: journalctl -u docker -n 50. Pada VPS dengan kernel khusus (OpenVZ/LXC) Docker tidak didukung.' });
  }
  const after = await status(remote);
  if (!after.infoOk) {
    throw new StepError('Docker terpasang tetapi tidak merespons (docker info gagal).', { fix: 'Cek: systemctl status docker dan journalctl -u docker -n 50.' });
  }
  return { skipped: false, note: `Docker terpasang (${after.version.replace(/^Docker version\s*/, '')})` };
}

module.exports = { status, ensure, APT_WAIT };
