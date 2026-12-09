'use strict';

// ── Windows-in-Docker Installer (dockur/windows) ────────────────────────────
// Referensi resmi: https://github.com/dockur/windows
//
// PENTING — dibaca sebelum ubah apapun di file ini:
// dockur/windows menjalankan Windows via KVM (hardware virtualization) di
// dalam container. Ini BUKAN sekedar "install app", ini butuh:
//   1) CPU host mendukung virtualization extension (Intel VT-x / AMD-V)
//   2) Extension itu DIEXPOSE ke VPS (banyak provider cloud/VPS BIASA
//      MEMATIKAN nested virtualization, jadi /dev/kvm TIDAK akan ada sama
//      sekali walau CPU fisiknya mendukung — ini keterbatasan provider,
//      BUKAN bug instalasi)
//   3) /dev/kvm harus muncul & bisa diakses di VPS tsb
//   4) RAM/disk cukup untuk ukuran yang diminta
//   5) Port web-viewer (default 8006) & RDP (default 3389) belum dipakai
//
// Karena itu SELALU jalankan checkCompatibility() dulu SEBELUM user
// dibebani biaya — kalau gagal, jangan tagih user sama sekali. Kalau lolos
// precheck tapi runInstall() tetap gagal di tengah jalan, jangan pernah
// laporkan "berhasil" — laporkan apa adanya + output log docker asli biar
// gampang didiagnosa, dan bersihkan container yang gagal (docker rm -f)
// supaya tidak nyangkut setengah jadi.

const { NodeSSH } = require('node-ssh');
const logger = require('./logger');

// ── Daftar versi resmi (persis sesuai tabel di README dockur/windows) ───────
// Sengaja HANYA mendukung kode resmi ini (bukan URL ISO custom) supaya bot
// tidak bisa dipakai untuk menyuruh VPS orang lain mengunduh file sembarangan.
const VERSIONS = {
  '11': { label: 'Windows 11 Pro', sizeGb: 8 },
  '11l': { label: 'Windows 11 LTSC', sizeGb: 5 },
  '11e': { label: 'Windows 11 Enterprise', sizeGb: 7 },
  '10': { label: 'Windows 10 Pro', sizeGb: 6 },
  '10l': { label: 'Windows 10 LTSC', sizeGb: 5 },
  '10e': { label: 'Windows 10 Enterprise', sizeGb: 6 },
  '8e': { label: 'Windows 8.1 Enterprise', sizeGb: 4 },
  '7u': { label: 'Windows 7 Ultimate', sizeGb: 4 },
  'vu': { label: 'Windows Vista Ultimate', sizeGb: 3 },
  'xp': { label: 'Windows XP Professional', sizeGb: 1 },
  '2k': { label: 'Windows 2000 Professional', sizeGb: 1 },
  '2025': { label: 'Windows Server 2025', sizeGb: 8 },
  '2022': { label: 'Windows Server 2022', sizeGb: 6 },
  '2019': { label: 'Windows Server 2019', sizeGb: 6 },
  '2016': { label: 'Windows Server 2016', sizeGb: 7 },
  '2012': { label: 'Windows Server 2012', sizeGb: 5 },
  '2008': { label: 'Windows Server 2008', sizeGb: 3 },
  '2003': { label: 'Windows Server 2003', sizeGb: 1 },
};

const IMAGE = 'docker.io/dockurr/windows';
const DEFAULT_WEB_PORT = 8006;
const DEFAULT_RDP_PORT = 3389;
const DEFAULT_RAM = '4G';
const DEFAULT_CPU = '2';
const DEFAULT_DISK = '64G';
const DEFAULT_USERNAME = 'Docker';
const DEFAULT_PASSWORD = 'admin';

function isValidVersion(code) {
  return Object.prototype.hasOwnProperty.call(VERSIONS, String(code));
}

function versionLabel(code) {
  return VERSIONS[code]?.label || code;
}

// "8G" / "64G" -> 8 / 64. Return null kalau format salah.
function parseSizeGB(str) {
  const m = String(str || '').trim().match(/^(\d{1,5})\s*g(b)?$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function isValidCpuCores(str) {
  const n = parseInt(String(str || '').trim(), 10);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : null;
}

function isValidPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// Nama container/volume: hanya izinkan karakter aman.
function sanitizeName(str) {
  return String(str || '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 40) || 'winbox';
}

// Bungkus value ke dalam single-quote shell yang aman, supaya password /
// username custom TIDAK BISA dipakai untuk command injection walau berisi
// karakter aneh ($ ` " \ dst).
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function trimOutput(s, max = 800) {
  if (!s) return '';
  const t = String(s).trim();
  return t.length > max ? t.slice(-max) : t;
}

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

// ── STEP 0: Precheck — WAJIB dipanggil sebelum user ditagih ────────────────
// Tidak mengubah apapun di VPS (kecuali modprobe kvm module kalau perlu &
// aman untuk dicoba), murni verifikasi. Selalu ssh.dispose() di akhir.
async function checkCompatibility({ sshConfig, ramSize, cpuCores, diskSize, webPort, rdpPort, privateConsole = false }) {
  const checks = [];
  let ssh;
  const fail = (msg) => ({ ok: false, checks, message: msg });

  try {
    ssh = await connectSSH(sshConfig);
    checks.push({ step: 'connect', ok: true });
  } catch (err) {
    checks.push({ step: 'connect', ok: false, output: err.message });
    return fail(`Gagal konek SSH ke VPS: ${err.message}`);
  }

  try {
    const whoami = await exec(ssh, 'whoami');
    const isRoot = whoami.stdout.trim() === 'root';
    const sudo = isRoot ? '' : 'sudo -n ';

    // Pastikan sudo non-interaktif tersedia kalau bukan root.
    if (!isRoot) {
      const sudoTest = await exec(ssh, `${sudo}whoami`);
      if (sudoTest.stdout.trim() !== 'root') {
        checks.push({ step: 'sudo', ok: false });
        return fail('User SSH ini bukan root dan tidak punya akses sudo tanpa password. Pakai user root, atau user dengan sudo NOPASSWD.');
      }
    }
    checks.push({ step: 'sudo', ok: true });

    // 1) OS check (harus Linux, jelas — tapi jaga-jaga kalau ada yang nyasar SSH ke router dll)
    const osCheck = await exec(ssh, 'uname -s');
    if (osCheck.stdout.trim() !== 'Linux') {
      checks.push({ step: 'os', ok: false, output: osCheck.stdout });
      return fail('VPS target bukan Linux. dockur/windows cuma bisa jalan di host Linux + Docker.');
    }
    checks.push({ step: 'os', ok: true });

    // 2) CPU virtualization extension (VT-x / AMD-V) harus ada di /proc/cpuinfo
    const vtx = await exec(ssh, "grep -cE '(vmx|svm)' /proc/cpuinfo || true");
    const vtxCount = parseInt(vtx.stdout.trim(), 10) || 0;
    if (vtxCount === 0) {
      checks.push({ step: 'cpu_virt_flag', ok: false });
      return fail(
        'CPU VPS ini TIDAK mengekspos flag virtualisasi (vmx/svm). Ini berarti KVM mustahil jalan di sini — ' +
        'kemungkinan besar karena provider VPS mematikan nested virtualization. dockur/windows TIDAK BISA dipasang di VPS ini. ' +
        'Coba VPS lain yang provider-nya secara eksplisit mendukung "nested virtualization" / KVM.'
      );
    }
    checks.push({ step: 'cpu_virt_flag', ok: true, output: `${vtxCount} core dengan flag vmx/svm` });

    // 3) /dev/kvm harus ada. Kalau belum ada, coba modprobe (aman, no-op kalau sudah ada).
    let kvmCheck = await exec(ssh, 'test -e /dev/kvm && echo yes || echo no');
    if (kvmCheck.stdout.trim() !== 'yes') {
      await exec(ssh, `${sudo}modprobe kvm 2>/dev/null; ${sudo}modprobe kvm_intel 2>/dev/null; ${sudo}modprobe kvm_amd 2>/dev/null; true`);
      kvmCheck = await exec(ssh, 'test -e /dev/kvm && echo yes || echo no');
    }
    if (kvmCheck.stdout.trim() !== 'yes') {
      checks.push({ step: 'kvm_device', ok: false });
      return fail(
        '/dev/kvm tidak ditemukan di VPS ini walau CPU-nya punya flag virtualisasi. ' +
        'Artinya nested virtualization DIMATIKAN oleh provider VPS kamu (umum terjadi di VPS cloud biasa/shared). ' +
        'dockur/windows TIDAK BISA jalan di sini sampai providernya mengaktifkan KVM passthrough/nested virtualization untuk VPS ini. ' +
        'Ini bukan kesalahan proses — silakan cek ke provider VPS kamu atau gunakan VPS lain yang mendukung KVM bersarang.'
      );
    }
    checks.push({ step: 'kvm_device', ok: true });

    // 4) Permission /dev/kvm harus bisa dibaca+ditulis oleh root/proses docker.
    const kvmPerm = await exec(ssh, `${sudo}test -r /dev/kvm -a -w /dev/kvm && echo ok || echo bad`);
    if (kvmPerm.stdout.trim() !== 'ok') {
      checks.push({ step: 'kvm_permission', ok: false });
      return fail('/dev/kvm ada tapi tidak bisa diakses baca/tulis (masalah permission di VPS ini).');
    }
    checks.push({ step: 'kvm_permission', ok: true });

    // 5) RAM cukup?
    const ramGb = parseSizeGB(ramSize) || parseSizeGB(DEFAULT_RAM);
    const memInfo = await exec(ssh, "free -m | awk '/^Mem:/{print $2}'");
    const totalRamMb = parseInt(memInfo.stdout.trim(), 10) || 0;
    const neededRamMb = ramGb * 1024 + 1024; // +1GB buat OS host
    if (totalRamMb < neededRamMb) {
      checks.push({ step: 'ram', ok: false, output: `${totalRamMb}MB tersedia, butuh ~${neededRamMb}MB` });
      return fail(`RAM VPS cuma ${totalRamMb}MB, sedangkan Windows minta ${ramGb}GB + minimal 1GB sisa buat host. Kecilkan RAM_SIZE atau pakai VPS RAM lebih besar.`);
    }
    checks.push({ step: 'ram', ok: true, output: `${totalRamMb}MB tersedia` });

    // 6) CPU cores cukup?
    const cores = isValidCpuCores(cpuCores) || parseInt(DEFAULT_CPU, 10);
    const nproc = await exec(ssh, 'nproc');
    const totalCores = parseInt(nproc.stdout.trim(), 10) || 0;
    if (totalCores < cores + 1) {
      checks.push({ step: 'cpu_cores', ok: false, output: `${totalCores} core tersedia, minta ${cores}` });
      return fail(`VPS cuma punya ${totalCores} core CPU, sedangkan diminta ${cores} core untuk Windows (sisakan minimal 1 core buat host). Kecilkan CPU_CORES atau pakai VPS lebih besar.`);
    }
    checks.push({ step: 'cpu_cores', ok: true, output: `${totalCores} core tersedia` });

    // 7) Disk cukup? (butuh diskSize + buffer image docker + ISO sementara)
    const diskGb = parseSizeGB(diskSize) || parseSizeGB(DEFAULT_DISK);
    const dfCheck = await exec(ssh, "df -Pk /opt 2>/dev/null | tail -1 | awk '{print $4}' || df -Pk / | tail -1 | awk '{print $4}'");
    const freeKb = parseInt(dfCheck.stdout.trim(), 10) || 0;
    const freeGb = Math.floor(freeKb / 1024 / 1024);
    const neededGb = diskGb + 10; // +10GB buffer image docker & ISO
    if (freeGb < neededGb) {
      checks.push({ step: 'disk', ok: false, output: `${freeGb}GB free, butuh ~${neededGb}GB` });
      return fail(`Sisa disk VPS cuma ${freeGb}GB, sedangkan butuh ~${neededGb}GB (DISK_SIZE ${diskGb}GB + buffer ISO/image). Kecilkan DISK_SIZE atau tambah storage VPS.`);
    }
    checks.push({ step: 'disk', ok: true, output: `${freeGb}GB free` });

    // 8) Port web-viewer & RDP belum dipakai proses lain.
    const wPort = isValidPort(webPort) ? webPort : DEFAULT_WEB_PORT;
    const rPort = isValidPort(rdpPort) ? rdpPort : DEFAULT_RDP_PORT;
    const portCheck = await exec(
      ssh,
      `(command -v ss >/dev/null 2>&1 && ss -H -tulwn) || (command -v netstat >/dev/null 2>&1 && netstat -tulwn) || echo NOPORTTOOL`
    );
    if (portCheck.stdout.includes('NOPORTTOOL')) {
      checks.push({ step: 'ports', ok: true, output: 'skip (tool cek port tidak tersedia)' });
    } else {
      const lines = portCheck.stdout.split('\n');
      const portInUse = (p) => lines.some(l => l.includes(`:${p} `) || l.includes(`:${p}\t`) || l.trim().endsWith(`:${p}`));
      const conflicts = [];
      if (portInUse(wPort)) conflicts.push(wPort);
      if (portInUse(rPort)) conflicts.push(rPort);
      if (conflicts.length > 0) {
        checks.push({ step: 'ports', ok: false, output: `Port dipakai: ${conflicts.join(', ')}` });
        return fail(`Port ${conflicts.join(' & ')} sudah dipakai proses lain di VPS ini. Pilih port web-viewer/RDP yang lain.`);
      }
      checks.push({ step: 'ports', ok: true });
    }

    // 9) Docker: kalau belum ada, cukup pastikan APT/network kemungkinan bisa install (cek koneksi keluar).
    const dockerCheck = await exec(ssh, 'command -v docker || true');
    if (!dockerCheck.stdout.trim()) {
      const netCheck = await exec(ssh, 'curl -sSI --max-time 8 https://get.docker.com >/dev/null && echo ok || echo fail');
      if (netCheck.stdout.trim() !== 'ok') {
        checks.push({ step: 'docker_installable', ok: false });
        return fail('Docker belum terpasang di VPS ini dan VPS tidak bisa akses internet keluar (get.docker.com) untuk instalasi otomatis. Pasang Docker manual dulu, atau cek firewall/DNS VPS.');
      }
      checks.push({ step: 'docker_installable', ok: true, output: 'Docker belum ada, akan diinstall otomatis' });
    } else {
      if (privateConsole) {
        const engine = await exec(ssh, `${sudo}docker version --format '{{.Server.Version}}'`);
        const major = /^([0-9]+)\./.exec(engine.stdout.trim())?.[1];
        if (engine.code !== 0 || Number(major || 0) < 28) {
          checks.push({ step: 'docker_private_ports', ok: false });
          return fail('Konsol privat membutuhkan Docker Engine 28 atau lebih baru. Perbarui Docker sebelum membayar.');
        }
      }
      checks.push({ step: 'docker_installable', ok: true, output: 'Docker sudah terpasang' });
    }

    return { ok: true, checks, message: 'Semua pengecekan lolos. VPS ini mendukung KVM dan resource-nya cukup.' };
  } catch (err) {
    logger.error(`[WindowsInstaller] precheck error: ${err.message}`);
    return fail(`Terjadi error saat pengecekan: ${err.message}`);
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

// ── STEP 1: Instalasi sebenarnya — HANYA dipanggil setelah precheck lolos
//     DAN pembayaran user berhasil. ────────────────────────────────────────
async function runInstall({ sshConfig, containerName, version, ramSize, cpuCores, diskSize, winUsername, winPassword, language,
  webPort, rdpPort, privateConsole = false }, onProgress, { openSsh = connectSSH, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const log = async (msg, stage) => { try { if (onProgress) await onProgress(msg, stage); } catch (_) {} };
  const steps = [];
  let ssh;

  const name = sanitizeName(containerName);
  const ver = isValidVersion(version) ? version : '11';
  const ram = parseSizeGB(ramSize) ? `${parseSizeGB(ramSize)}G` : DEFAULT_RAM;
  const cpu = isValidCpuCores(cpuCores) ? String(isValidCpuCores(cpuCores)) : DEFAULT_CPU;
  const disk = parseSizeGB(diskSize) ? `${parseSizeGB(diskSize)}G` : DEFAULT_DISK;
  const user = (winUsername && String(winUsername).trim()) || DEFAULT_USERNAME;
  const pass = (winPassword && String(winPassword).trim()) || DEFAULT_PASSWORD;
  const wPort = isValidPort(webPort) ? webPort : DEFAULT_WEB_PORT;
  const rPort = isValidPort(rdpPort) ? rdpPort : DEFAULT_RDP_PORT;
  const storagePath = `/opt/dockur-windows/${name}`;

  try {
    await log('🔌 Menghubungkan SSH ke VPS...', 'connect');
    ssh = await openSsh(sshConfig);
    steps.push({ step: 'connect', ok: true });
    await log('✅ Terhubung.');

    const whoami = await exec(ssh, 'whoami');
    const isRoot = whoami.stdout.trim() === 'root';
    const sudo = isRoot ? '' : 'sudo ';

    // Safety re-check: /dev/kvm WAJIB masih ada persis sebelum eksekusi.
    // (precheck sudah lolos sebelumnya, tapi kondisi VPS bisa berubah kalau
    // ada jeda waktu cukup lama antara precheck & pembayaran selesai)
    await log('Memeriksa ulang KVM.', 'virtual');
    const kvmCheck = await exec(ssh, 'test -e /dev/kvm && echo yes || echo no');
    if (kvmCheck.stdout.trim() !== 'yes') {
      steps.push({ step: 'kvm_recheck', ok: false });
      throw new Error('/dev/kvm sudah tidak ada lagi di VPS ini (berubah sejak pengecekan awal). Instalasi dibatalkan demi keamanan, tidak ada perintah destruktif yang dijalankan.');
    }
    steps.push({ step: 'kvm_recheck', ok: true });

    // Container dengan nama sama belum ada?
    const existing = await exec(ssh, `${sudo}docker ps -a --filter "name=^/${name}$" --format '{{.Names}}' 2>/dev/null || true`);
    if (existing.stdout.trim() === name) {
      steps.push({ step: 'name_conflict', ok: false });
      throw new Error(`Container dengan nama "${name}" sudah ada di VPS ini. Instalasi dibatalkan supaya tidak menimpa instalasi Windows yang sudah ada.`);
    }
    steps.push({ step: 'name_conflict', ok: true });

    // 1) Docker
    await log('🐳 Mengecek/menginstall Docker...', 'docker');
    const dockerCheck = await exec(ssh, 'command -v docker || true');
    if (!dockerCheck.stdout.trim()) {
      const dockerInstall = await exec(ssh, `curl -fsSL https://get.docker.com/ | CHANNEL=stable ${sudo}bash`);
      if (dockerInstall.code !== 0) {
        steps.push({ step: 'docker_install', ok: false, output: trimOutput(dockerInstall.stderr) });
        throw new Error(`Gagal install Docker:\n${trimOutput(dockerInstall.stderr, 400)}`);
      }
    }
    await exec(ssh, `${sudo}systemctl enable --now docker`);
    const dockerActive = await exec(ssh, 'systemctl is-active docker');
    if (dockerActive.stdout.trim() !== 'active') {
      steps.push({ step: 'docker', ok: false, output: trimOutput(dockerActive.stdout + dockerActive.stderr) });
      throw new Error('Docker gagal aktif di VPS ini. Cek `systemctl status docker` manual.');
    }
    steps.push({ step: 'docker', ok: true });
    await log('✅ Docker aktif.');
    if (privateConsole) {
      const versionCheck = await exec(ssh, `${sudo}docker version --format '{{.Server.Version}}'`);
      const major = /^([0-9]+)\./.exec(versionCheck.stdout.trim())?.[1];
      if (versionCheck.code !== 0 || Number(major || 0) < 28) {
        steps.push({ step: 'docker_private_ports', ok: false });
        throw new Error('Konsol privat membutuhkan Docker Engine 28 atau lebih baru.');
      }
    }

    // 2) Re-check port bentrok sesaat sebelum run (race condition guard)
    await log('🔍 Mengecek ulang port...', 'ports');
    const portCheck = await exec(ssh, `(command -v ss >/dev/null 2>&1 && ss -H -tulwn) || echo NOPORTTOOL`);
    if (!portCheck.stdout.includes('NOPORTTOOL')) {
      const lines = portCheck.stdout.split('\n');
      const portInUse = (p) => lines.some(l => l.includes(`:${p} `) || l.trim().endsWith(`:${p}`));
      if (portInUse(wPort) || portInUse(rPort)) {
        steps.push({ step: 'port_recheck', ok: false });
        throw new Error(`Port ${wPort} atau ${rPort} baru saja dipakai proses lain di VPS ini. Instalasi dibatalkan, tidak ada container yang dibuat.`);
      }
    }
    steps.push({ step: 'port_recheck', ok: true });

    // 3) Siapkan folder storage
    await exec(ssh, `${sudo}mkdir -p ${storagePath}`);
    steps.push({ step: 'storage_dir', ok: true });

    // 4) Pull image dulu (biar error "image tidak ketemu / no internet" jelas
    //    terpisah dari error "gagal start container")
    await log(`📦 Menarik image Docker (${IMAGE})... ini bisa makan waktu beberapa menit.`, 'image');
    const pull = await exec(ssh, `${sudo}docker pull ${IMAGE}`);
    if (pull.code !== 0) {
      steps.push({ step: 'docker_pull', ok: false, output: trimOutput(pull.stderr) });
      throw new Error(`Gagal menarik image Docker:\n${trimOutput(pull.stderr, 400)}`);
    }
    steps.push({ step: 'docker_pull', ok: true });
    await log('✅ Image siap.');

    // 5) Jalankan container — persis mengikuti opsi resmi README dockur/windows:
    //    devices: /dev/kvm, /dev/net/tun | cap_add: NET_ADMIN
    //    env: VERSION, RAM_SIZE, CPU_CORES, DISK_SIZE, USERNAME, PASSWORD[, LANGUAGE]
    //    ports: <web>:8006, <rdp>:3389/tcp, <rdp>:3389/udp
    await log(`🚀 Menjalankan container Windows (${versionLabel(ver)})...`, 'launch');
    const envArgs = [
      `-e ${shQuote(`VERSION=${ver}`)}`,
      `-e ${shQuote(`RAM_SIZE=${ram}`)}`,
      `-e ${shQuote(`CPU_CORES=${cpu}`)}`,
      `-e ${shQuote(`DISK_SIZE=${disk}`)}`,
      `-e ${shQuote(`USERNAME=${user}`)}`,
      `-e ${shQuote(`PASSWORD=${pass}`)}`,
    ];
    if (language && String(language).trim()) {
      envArgs.push(`-e ${shQuote(`LANGUAGE=${String(language).trim()}`)}`);
    }
    const runCmd = [
      `${sudo}docker run -d`,
      `--name ${shQuote(name)}`,
      `--restart always`,
      `--stop-timeout 120`,
      ...envArgs,
      ...(privateConsole ? [`-p 127.0.0.1:${wPort}:8006/tcp`, `-p 127.0.0.1:${rPort}:3389/tcp`] :
        [`-p ${wPort}:8006`, `-p ${rPort}:3389/tcp`, `-p ${rPort}:3389/udp`]),
      `--device=/dev/kvm`,
      `--device=/dev/net/tun`,
      `--cap-add NET_ADMIN`,
      `-v ${shQuote(`${storagePath}:/storage`)}`,
      IMAGE,
    ].join(' ');

    const run = await exec(ssh, runCmd);
    if (run.code !== 0) {
      steps.push({ step: 'docker_run', ok: false, output: trimOutput(run.stderr) });
      // Bersihkan sisa container kalau sempat setengah dibuat.
      await exec(ssh, `${sudo}docker rm -f ${shQuote(name)} 2>/dev/null || true`);
      throw new Error(`Gagal menjalankan container Windows:\n${trimOutput(run.stderr, 500)}`);
    }
    steps.push({ step: 'docker_run', ok: true, output: run.stdout.trim() });
    await log('✅ Container dibuat, menunggu Windows mulai boot...');

    // 6) Verifikasi container benar-benar hidup (bukan crash-loop) —
    //    dicek 2x dengan jeda supaya ketahuan kalau langsung restart terus.
    await wait(6000);
    let status1 = await exec(ssh, `${sudo}docker ps --filter "name=^/${name}$" --format '{{.Status}}'`);
    await wait(6000);
    let status2 = await exec(ssh, `${sudo}docker ps --filter "name=^/${name}$" --format '{{.Status}}'`);

    const running1 = status1.stdout.trim().toLowerCase().startsWith('up');
    const running2 = status2.stdout.trim().toLowerCase().startsWith('up');

    if (!running1 || !running2) {
      const logs = await exec(ssh, `${sudo}docker logs --tail 60 ${shQuote(name)} 2>&1`);
      steps.push({ step: 'verify', ok: false, output: trimOutput(logs.stdout, 1500) });
      return {
        ok: false, steps,
        message: `Container dibuat tapi tidak stabil (kemungkinan crash-loop). Log terakhir:\n${trimOutput(logs.stdout, 1500)}`,
        containerName: name,
      };
    }
    steps.push({ step: 'verify', ok: true, output: status2.stdout.trim() });

    await log('Container aktif. Proses pemasangan di dalam Windows masih berjalan.', 'boot');

    return {
      ok: true,
      steps,
      containerName: name,
      version: ver,
      versionLabel: versionLabel(ver),
      ram, cpu, disk,
      webPort: wPort,
      rdpPort: rPort,
      username: user,
      password: pass,
      storagePath,
    };
  } catch (err) {
    logger.error(`[WindowsInstaller] berhenti di tahap ${steps.at(-1)?.step || 'connect'}`);
    return { ok: false, steps, message: err.message, containerName: name };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

module.exports = {
  VERSIONS, IMAGE,
  DEFAULT_WEB_PORT, DEFAULT_RDP_PORT, DEFAULT_RAM, DEFAULT_CPU, DEFAULT_DISK, DEFAULT_USERNAME, DEFAULT_PASSWORD,
  isValidVersion, versionLabel, parseSizeGB, isValidCpuCores, isValidPort, sanitizeName,
  checkCompatibility, runInstall,
};
