'use strict';

// ── Node Installer — SSH langsung dari bot ke VPS kedua/ketiga ─────────────
// PERINGATAN: modul ini menjalankan perintah level root di server lain atas
// permintaan eksplisit admin. Kredensial SSH hanya dipakai sekali per proses
// instalasi dan TIDAK disimpan permanen (session dihapus begitu proses
// selesai/gagal). Fitur ini hanya boleh dipanggil oleh admin/owner bot.

const { NodeSSH } = require('node-ssh');
const logger = require('./logger');

async function connectSSH({ host, port, username, password, privateKey }) {
  const ssh = new NodeSSH();
  const config = { host, port: port || 22, username: username || 'root', readyTimeout: 20000 };
  if (privateKey) config.privateKey = privateKey;
  else config.password = password;
  await ssh.connect(config);
  return ssh;
}

async function exec(ssh, command) {
  return ssh.execCommand(command, { cwd: '/root' });
}

function trimOutput(s, max = 500) {
  if (!s) return '';
  return s.length > max ? s.slice(-max) : s;
}

// ── Jalankan instalasi Wings lengkap secara otomatis ────────────────────────
// deployCommand: string command `wings configure --panel-url ... --token ... --node ...`
// ATAU (fallback) berupa null — kalau null, configRaw (isi config.yml mentah)
// akan ditulis langsung ke /etc/pterodactyl/config.yml.
async function runFullInstall({ sshConfig, deployCommand, configRaw, sslConfig }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  const steps = [];
  let ssh;

  try {
    await log('🔌 Menghubungkan SSH ke VPS...');
    ssh = await connectSSH(sshConfig);
    steps.push({ step: 'connect', ok: true });
    await log('✅ Terhubung.');

    // Pastikan user punya akses root/sudo
    const whoami = await exec(ssh, 'whoami');
    const isRoot = whoami.stdout.trim() === 'root';
    const sudo = isRoot ? '' : 'sudo ';

    // 1) Docker
    await log('🐳 Mengecek/menginstall Docker...');
    const dockerCheck = await exec(ssh, 'command -v docker');
    if (!dockerCheck.stdout.trim()) {
      const dockerInstall = await exec(ssh, `curl -sSL https://get.docker.com/ | CHANNEL=stable ${sudo}bash`);
      if (dockerInstall.code !== 0) {
        steps.push({ step: 'docker_install', ok: false, output: trimOutput(dockerInstall.stderr) });
        throw new Error(`Gagal install Docker:\n${trimOutput(dockerInstall.stderr, 300)}`);
      }
    }
    await exec(ssh, `${sudo}systemctl enable --now docker`);
    const dockerActive = await exec(ssh, 'systemctl is-active docker');
    if (dockerActive.stdout.trim() !== 'active') {
      steps.push({ step: 'docker', ok: false, output: trimOutput(dockerActive.stdout + dockerActive.stderr) });
      throw new Error('Docker gagal aktif setelah instalasi. Cek `systemctl status docker` manual.');
    }
    steps.push({ step: 'docker', ok: true });
    await log('✅ Docker aktif.');

    // 2) Wings binary
    await log('📦 Mengunduh Wings...');
    await exec(ssh, `${sudo}mkdir -p /etc/pterodactyl`);
    const arch = await exec(ssh, 'uname -m');
    const archSuffix = arch.stdout.trim() === 'x86_64' ? 'amd64' : 'arm64';
    const dl = await exec(ssh, `${sudo}curl -L -o /usr/local/bin/wings "https://github.com/pterodactyl/wings/releases/latest/download/wings_linux_${archSuffix}"`);
    if (dl.code !== 0) {
      steps.push({ step: 'wings_binary', ok: false, output: trimOutput(dl.stderr) });
      throw new Error(`Gagal download Wings:\n${trimOutput(dl.stderr, 300)}`);
    }
    await exec(ssh, `${sudo}chmod u+x /usr/local/bin/wings`);
    steps.push({ step: 'wings_binary', ok: true });
    await log('✅ Wings binary terpasang.');

    // 3) SSL (opsional, sebelum configure supaya cert sudah ada saat wings jalan)
    if (sslConfig && sslConfig.enabled) {
      await log('🔒 Membuat sertifikat SSL via certbot (butuh DNS & port 80 sudah benar)...');
      await exec(ssh, `${sudo}apt-get update -y`);
      await exec(ssh, `${sudo}apt-get install -y certbot`);
      const email = sslConfig.email || `admin@${sslConfig.fqdn}`;
      const certbot = await exec(ssh, `${sudo}certbot certonly --standalone -d ${sslConfig.fqdn} --non-interactive --agree-tos -m ${email} --preferred-challenges http`);
      if (certbot.code !== 0) {
        steps.push({ step: 'ssl', ok: false, output: trimOutput(certbot.stderr) });
        await log(`⚠️ SSL gagal dibuat otomatis (lanjut tanpa SSL dulu):\n${trimOutput(certbot.stderr, 400)}`);
      } else {
        steps.push({ step: 'ssl', ok: true });
        await log('✅ Sertifikat SSL berhasil dibuat.');
      }
    }

    // 4) Configure Wings
    await log('⚙️ Mengonfigurasi Wings...');
    if (deployCommand) {
      const configure = await exec(ssh, `${sudo}${deployCommand}`);
      if (configure.code !== 0) {
        steps.push({ step: 'configure', ok: false, output: trimOutput(configure.stderr) });
        throw new Error(`Gagal configure Wings:\n${trimOutput(configure.stderr, 300)}`);
      }
    } else if (configRaw) {
      const marker = 'EOFPTERODACTYLCONFIG';
      const writeRes = await ssh.execCommand(`${sudo}tee /etc/pterodactyl/config.yml > /dev/null << '${marker}'\n${configRaw}\n${marker}`);
      if (writeRes.code !== 0) {
        steps.push({ step: 'configure', ok: false, output: trimOutput(writeRes.stderr) });
        throw new Error(`Gagal menulis config.yml:\n${trimOutput(writeRes.stderr, 300)}`);
      }
    } else {
      throw new Error('Tidak ada deployCommand maupun configRaw — tidak bisa configure Wings.');
    }
    steps.push({ step: 'configure', ok: true });
    await log('✅ Wings terkonfigurasi.');

    // 5) systemd service
    await log('🛠 Membuat systemd service...');
    const serviceFile = [
      '[Unit]',
      'Description=Pterodactyl Wings Daemon',
      'After=docker.service',
      'Requires=docker.service',
      'PartOf=docker.service',
      '',
      '[Service]',
      'User=root',
      'WorkingDirectory=/etc/pterodactyl',
      'LimitNOFILE=4096',
      'PIDFile=/var/run/wings/daemon.pid',
      'ExecStart=/usr/local/bin/wings',
      'Restart=on-failure',
      'StartLimitInterval=180',
      'StartLimitBurst=30',
      'RestartSec=5s',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n');
    const svcMarker = 'EOFWINGSSERVICE';
    await ssh.execCommand(`${sudo}tee /etc/systemd/system/wings.service > /dev/null << '${svcMarker}'\n${serviceFile}\n${svcMarker}`);
    await exec(ssh, `${sudo}systemctl daemon-reload`);
    await exec(ssh, `${sudo}systemctl enable --now wings`);
    steps.push({ step: 'systemd', ok: true });
    await log('✅ Service systemd Wings dibuat & dijalankan.');

    // 6) Verify
    await log('🔍 Memverifikasi status Wings (tunggu ±5 detik)...');
    await new Promise(r => setTimeout(r, 5000));
    const status = await exec(ssh, 'systemctl is-active wings');
    const isActive = status.stdout.trim() === 'active';
    steps.push({ step: 'verify', ok: isActive, output: trimOutput(status.stdout + status.stderr) });

    if (!isActive) {
      const journal = await exec(ssh, 'journalctl -u wings -n 40 --no-pager');
      return { ok: false, steps, message: `Wings terpasang tapi belum aktif. Log terakhir:\n${trimOutput(journal.stdout, 1200)}` };
    }

    await log('🎉 Wings berhasil terpasang dan AKTIF!');
    return { ok: true, steps };
  } catch (err) {
    logger.error(`[NodeInstaller] ${err.message}`);
    return { ok: false, steps, message: err.message };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

module.exports = { connectSSH, runFullInstall };
