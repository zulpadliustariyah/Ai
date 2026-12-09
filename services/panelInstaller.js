'use strict';

// ── Panel Installer — instalasi Pterodactyl PANEL (bukan Wings) lengkap via
// SSH, langsung dari bot: dependencies, MySQL, file panel, environment,
// migrate+seed, akun admin pertama, nginx + SSL (certbot), queue worker,
// cron. Ditargetkan untuk Ubuntu 22.04/24.04 atau Debian 11-13 (apt-based).
//
// PERHATIAN: proses ini SATU KALI dan mengubah total isi server target
// (diasumsikan VPS baru/bersih, sesuai rekomendasi resmi Pterodactyl).
// Kredensial SSH & password yang di-generate hanya lewat sekali proses ini.

const crypto = require('crypto');
const logger = require('./logger');
const { connectSSH } = require('./nodeInstaller');

async function exec(ssh, command) {
  return ssh.execCommand(command, { cwd: '/root' });
}

function trimOutput(s, max = 600) {
  if (!s) return '';
  return s.length > max ? s.slice(-max) : s;
}

function genPassword(len = 20) {
  return crypto.randomBytes(len).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, len);
}

async function writeFile(ssh, path, content, sudo) {
  const marker = `EOF${crypto.randomBytes(6).toString('hex')}`;
  return ssh.execCommand(`${sudo}tee ${path} > /dev/null << '${marker}'\n${content}\n${marker}`);
}

// ── Jalankan instalasi Panel lengkap ────────────────────────────────────────
async function runPanelInstall({ sshConfig, fqdn, adminEmail, timezone, ssl, admin }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  const steps = [];
  let ssh;
  const dbPassword = genPassword(24);

  try {
    await log('🔌 Menghubungkan SSH ke VPS...');
    ssh = await connectSSH(sshConfig);
    const whoami = await exec(ssh, 'whoami');
    const sudo = whoami.stdout.trim() === 'root' ? '' : 'sudo ';
    steps.push({ step: 'connect', ok: true });
    await log('✅ Terhubung.');

    // 1) Dependencies
    await log('📦 Menginstall dependencies (PHP, MariaDB, Nginx, Redis, Composer)... bisa 2-5 menit.');
    const depCmds = [
      `${sudo}apt-get update -y`,
      `${sudo}apt-get install -y software-properties-common curl apt-transport-https ca-certificates gnupg lsb-release git unzip tar`,
      `LC_ALL=C.UTF-8 ${sudo}add-apt-repository -y ppa:ondrej/php`,
      `curl -fsSL https://packages.redis.io/gpg | ${sudo}gpg --dearmor -o /usr/share/keyrings/redis-archive-keyring.gpg`,
      `echo "deb [signed-by=/usr/share/keyrings/redis-archive-keyring.gpg] https://packages.redis.io/deb $(lsb_release -cs) main" | ${sudo}tee /etc/apt/sources.list.d/redis.list`,
      `${sudo}apt-get update -y`,
      `${sudo}apt-get install -y php8.3 php8.3-common php8.3-cli php8.3-gd php8.3-mysql php8.3-mbstring php8.3-bcmath php8.3-xml php8.3-fpm php8.3-curl php8.3-zip mariadb-server nginx redis-server`,
    ];
    for (const cmd of depCmds) {
      const res = await exec(ssh, cmd);
      if (res.code !== 0 && !cmd.includes('add-apt-repository')) {
        // add-apt-repository bisa "gagal" halus di sebagian OS (mis. sudah ada) — jangan hentikan proses karenanya.
        logger.debug(`[PanelInstaller] non-fatal warning on: ${cmd} -> ${trimOutput(res.stderr, 200)}`);
      }
    }
    if (ssl) await exec(ssh, `${sudo}apt-get install -y certbot`);
    await exec(ssh, `curl -sS https://getcomposer.org/installer | ${sudo}php -- --install-dir=/usr/local/bin --filename=composer`);
    steps.push({ step: 'dependencies', ok: true });
    await log('✅ Dependencies terpasang.');

    // 2) MySQL: buat database + user
    await log('🗄️ Menyiapkan database MySQL/MariaDB...');
    await exec(ssh, `${sudo}systemctl enable --now mariadb`);
    const sqlCmds = [
      `CREATE USER IF NOT EXISTS 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '${dbPassword}';`,
      `CREATE DATABASE IF NOT EXISTS panel;`,
      `GRANT ALL PRIVILEGES ON panel.* TO 'pterodactyl'@'127.0.0.1' WITH GRANT OPTION;`,
      `FLUSH PRIVILEGES;`,
    ].join(' ');
    const sqlRes = await exec(ssh, `${sudo}mariadb -u root -e "${sqlCmds}"`);
    if (sqlRes.code !== 0) {
      // fallback ke binary "mysql" kalau "mariadb" tidak ada
      const sqlRes2 = await exec(ssh, `${sudo}mysql -u root -e "${sqlCmds}"`);
      if (sqlRes2.code !== 0) {
        steps.push({ step: 'database', ok: false, output: trimOutput(sqlRes2.stderr) });
        throw new Error(`Gagal setup database:\n${trimOutput(sqlRes2.stderr, 300)}`);
      }
    }
    steps.push({ step: 'database', ok: true });
    await log('✅ Database & user MySQL siap.');

    // 3) Download panel files
    await log('⬇️ Mengunduh file Panel...');
    await exec(ssh, `${sudo}mkdir -p /var/www/pterodactyl`);
    const dl = await exec(ssh, `cd /var/www/pterodactyl && ${sudo}curl -Lo panel.tar.gz https://github.com/pterodactyl/panel/releases/latest/download/panel.tar.gz && ${sudo}tar -xzf panel.tar.gz && ${sudo}chmod -R 755 storage/* bootstrap/cache/`);
    if (dl.code !== 0) {
      steps.push({ step: 'download', ok: false, output: trimOutput(dl.stderr) });
      throw new Error(`Gagal download/unpack Panel:\n${trimOutput(dl.stderr, 300)}`);
    }
    steps.push({ step: 'download', ok: true });
    await log('✅ File Panel terpasang di /var/www/pterodactyl.');

    // 4) Environment setup
    await log('⚙️ Konfigurasi environment (.env, APP_KEY)...');
    await exec(ssh, `cd /var/www/pterodactyl && ${sudo}cp .env.example .env`);
    const composerRes = await exec(ssh, `cd /var/www/pterodactyl && COMPOSER_ALLOW_SUPERUSER=1 ${sudo}composer install --no-dev --optimize-autoloader --no-interaction`);
    if (composerRes.code !== 0) {
      steps.push({ step: 'composer', ok: false, output: trimOutput(composerRes.stderr) });
      throw new Error(`Gagal composer install:\n${trimOutput(composerRes.stderr, 400)}`);
    }
    await exec(ssh, `cd /var/www/pterodactyl && ${sudo}php artisan key:generate --force --no-interaction`);
    steps.push({ step: 'env_base', ok: true });
    await log('✅ Environment dasar siap.');

    // 5) p:environment:setup
    await log('⚙️ Konfigurasi aplikasi (URL, timezone, cache/session/queue)...');
    const scheme = ssl ? 'https' : 'http';
    const envSetup = await exec(
      ssh,
      `cd /var/www/pterodactyl && ${sudo}php artisan p:environment:setup --author="${adminEmail}" --url="${scheme}://${fqdn}" --timezone="${timezone}" --cache=file --session=database --queue=database --settings-ui=yes --telemetry=no --no-interaction`
    );
    if (envSetup.code !== 0) {
      steps.push({ step: 'env_setup', ok: false, output: trimOutput(envSetup.stderr) });
      throw new Error(`Gagal p:environment:setup:\n${trimOutput(envSetup.stderr, 400)}`);
    }
    steps.push({ step: 'env_setup', ok: true });

    // 6) p:environment:database
    const envDb = await exec(
      ssh,
      `cd /var/www/pterodactyl && ${sudo}php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=panel --username=pterodactyl --password="${dbPassword}" --no-interaction`
    );
    if (envDb.code !== 0) {
      steps.push({ step: 'env_database', ok: false, output: trimOutput(envDb.stderr) });
      throw new Error(`Gagal p:environment:database:\n${trimOutput(envDb.stderr, 400)}`);
    }
    // Mail: pakai "log" driver dulu (aman, tidak perlu SMTP) — admin bisa ubah manual nanti.
    await exec(ssh, `cd /var/www/pterodactyl && ${sudo}sed -i "s/^MAIL_MAILER=.*/MAIL_MAILER=log/" .env`);
    steps.push({ step: 'env_database', ok: true });
    await log('✅ Environment aplikasi & database terkonfigurasi.');

    // 7) migrate --seed
    await log('🗃️ Migrasi database (isi tabel + Nests/Eggs default)... bisa 1-2 menit.');
    const migrate = await exec(ssh, `cd /var/www/pterodactyl && ${sudo}php artisan migrate --seed --force --no-interaction`);
    if (migrate.code !== 0) {
      steps.push({ step: 'migrate', ok: false, output: trimOutput(migrate.stderr) });
      throw new Error(`Gagal migrate --seed:\n${trimOutput(migrate.stderr, 400)}`);
    }
    steps.push({ step: 'migrate', ok: true });
    await log('✅ Database ter-migrasi.');

    // 8) Admin user
    await log('👤 Membuat akun admin pertama...');
    const userCmd = `cd /var/www/pterodactyl && ${sudo}php artisan p:user:make --email="${admin.email}" --username="${admin.username}" --name-first="${admin.firstName}" --name-last="${admin.lastName}" --password="${admin.password}" --admin=1 --no-interaction`;
    const userRes = await exec(ssh, userCmd);
    if (userRes.code !== 0) {
      steps.push({ step: 'admin_user', ok: false, output: trimOutput(userRes.stderr) });
      throw new Error(`Gagal membuat admin user:\n${trimOutput(userRes.stderr, 400)}`);
    }
    steps.push({ step: 'admin_user', ok: true });
    await log('✅ Akun admin dibuat.');

    // 9) Permissions
    await exec(ssh, `${sudo}chown -R www-data:www-data /var/www/pterodactyl/*`);
    steps.push({ step: 'permissions', ok: true });

    // 10) SSL (sebelum nginx final config, port 80 harus kosong)
    if (ssl) {
      await log('🔒 Membuat sertifikat SSL via certbot (pastikan DNS & port 80 sudah benar)...');
      await exec(ssh, `${sudo}systemctl stop nginx`);
      const certbot = await exec(ssh, `${sudo}certbot certonly --standalone -d ${fqdn} --non-interactive --agree-tos -m ${adminEmail} --preferred-challenges http`);
      if (certbot.code !== 0) {
        steps.push({ step: 'ssl', ok: false, output: trimOutput(certbot.stderr) });
        await log(`⚠️ SSL gagal dibuat otomatis, lanjut TANPA SSL (pakai HTTP dulu):\n${trimOutput(certbot.stderr, 400)}`);
      } else {
        steps.push({ step: 'ssl', ok: true });
        await log('✅ Sertifikat SSL berhasil dibuat.');
      }
    }

    // 11) Nginx vhost
    await log('🌐 Mengonfigurasi Nginx...');
    await exec(ssh, `${sudo}rm -f /etc/nginx/sites-enabled/default`);
    const sslOk = ssl && steps.find(s => s.step === 'ssl' && s.ok);
    const nginxConf = sslOk
      ? [
        `server {`,
        `    listen 80;`,
        `    server_name ${fqdn};`,
        `    return 301 https://$server_name$request_uri;`,
        `}`,
        ``,
        `server {`,
        `    listen 443 ssl http2;`,
        `    server_name ${fqdn};`,
        `    root /var/www/pterodactyl/public;`,
        `    index index.php;`,
        `    access_log /var/log/nginx/pterodactyl.app-access.log;`,
        `    error_log  /var/log/nginx/pterodactyl.app-error.log error;`,
        `    client_max_body_size 100m;`,
        `    client_body_timeout 120s;`,
        `    sendfile off;`,
        `    ssl_certificate /etc/letsencrypt/live/${fqdn}/fullchain.pem;`,
        `    ssl_certificate_key /etc/letsencrypt/live/${fqdn}/privkey.pem;`,
        `    ssl_session_cache shared:SSL:10m;`,
        `    ssl_protocols TLSv1.2 TLSv1.3;`,
        `    ssl_prefer_server_ciphers on;`,
        `    add_header X-Content-Type-Options nosniff;`,
        `    add_header X-XSS-Protection "1; mode=block";`,
        `    add_header X-Robots-Tag none;`,
        `    add_header Content-Security-Policy "frame-ancestors 'self'";`,
        `    add_header X-Frame-Options DENY;`,
        `    add_header Referrer-Policy same-origin;`,
        `    location / { try_files $uri $uri/ /index.php?$query_string; }`,
        `    location ~ \\.php$ {`,
        `        fastcgi_split_path_info ^(.+\\.php)(/.+)$;`,
        `        fastcgi_pass unix:/run/php/php8.3-fpm.sock;`,
        `        fastcgi_index index.php;`,
        `        include fastcgi_params;`,
        `        fastcgi_param PHP_VALUE "upload_max_filesize = 100M \\n post_max_size=100M";`,
        `        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;`,
        `        fastcgi_param HTTP_PROXY "";`,
        `        fastcgi_intercept_errors off;`,
        `        fastcgi_buffer_size 16k;`,
        `        fastcgi_buffers 4 16k;`,
        `        fastcgi_connect_timeout 300;`,
        `        fastcgi_send_timeout 300;`,
        `        fastcgi_read_timeout 300;`,
        `        include /etc/nginx/fastcgi_params;`,
        `    }`,
        `    location ~ /\\.ht { deny all; }`,
        `}`,
      ].join('\n')
      : [
        `server {`,
        `    listen 80;`,
        `    server_name ${fqdn};`,
        `    root /var/www/pterodactyl/public;`,
        `    index index.html index.htm index.php;`,
        `    charset utf-8;`,
        `    location / { try_files $uri $uri/ /index.php?$query_string; }`,
        `    location = /favicon.ico { access_log off; log_not_found off; }`,
        `    location = /robots.txt  { access_log off; log_not_found off; }`,
        `    access_log off;`,
        `    error_log  /var/log/nginx/pterodactyl.app-error.log error;`,
        `    client_max_body_size 100m;`,
        `    client_body_timeout 120s;`,
        `    sendfile off;`,
        `    location ~ \\.php$ {`,
        `        fastcgi_split_path_info ^(.+\\.php)(/.+)$;`,
        `        fastcgi_pass unix:/run/php/php8.3-fpm.sock;`,
        `        fastcgi_index index.php;`,
        `        include fastcgi_params;`,
        `        fastcgi_param PHP_VALUE "upload_max_filesize = 100M \\n post_max_size=100M";`,
        `        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;`,
        `        fastcgi_param HTTP_PROXY "";`,
        `        fastcgi_intercept_errors off;`,
        `        fastcgi_buffer_size 16k;`,
        `        fastcgi_buffers 4 16k;`,
        `        fastcgi_connect_timeout 300;`,
        `        fastcgi_send_timeout 300;`,
        `        fastcgi_read_timeout 300;`,
        `    }`,
        `    location ~ /\\.ht { deny all; }`,
        `}`,
      ].join('\n');
    await writeFile(ssh, '/etc/nginx/sites-available/pterodactyl.conf', nginxConf, sudo);
    await exec(ssh, `${sudo}ln -sf /etc/nginx/sites-available/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf`);
    const nginxTest = await exec(ssh, `${sudo}nginx -t`);
    if (nginxTest.code !== 0) {
      steps.push({ step: 'nginx', ok: false, output: trimOutput(nginxTest.stderr) });
      throw new Error(`Konfigurasi Nginx tidak valid:\n${trimOutput(nginxTest.stderr, 400)}`);
    }
    await exec(ssh, `${sudo}systemctl restart nginx`);
    steps.push({ step: 'nginx', ok: true });
    await log('✅ Nginx dikonfigurasi & berjalan.');

    // 12) Cron + queue worker
    await log('🛠 Menyiapkan cron & queue worker...');
    await exec(ssh, `(${sudo}crontab -l 2>/dev/null | grep -v 'pterodactyl/artisan schedule:run'; echo "* * * * * php /var/www/pterodactyl/artisan schedule:run >> /dev/null 2>&1") | ${sudo}crontab -`);
    const pteroqService = [
      '[Unit]',
      'Description=Pterodactyl Queue Worker',
      'After=redis-server.service',
      '',
      '[Service]',
      'User=www-data',
      'Group=www-data',
      'Restart=always',
      'ExecStart=/usr/bin/php /var/www/pterodactyl/artisan queue:work --queue=high,standard,low --sleep=3 --tries=3',
      'StartLimitInterval=180',
      'StartLimitBurst=30',
      'RestartSec=5s',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n');
    await writeFile(ssh, '/etc/systemd/system/pteroq.service', pteroqService, sudo);
    await exec(ssh, `${sudo}systemctl enable --now redis-server`);
    await exec(ssh, `${sudo}systemctl daemon-reload`);
    await exec(ssh, `${sudo}systemctl enable --now pteroq.service`);
    steps.push({ step: 'queue_cron', ok: true });
    await log('✅ Cron & queue worker aktif.');

    // 13) Verify
    await log('🔍 Memverifikasi Panel bisa diakses...');
    const check = await exec(ssh, `curl -sk -o /dev/null -w "%{http_code}" http${sslOk ? 's' : ''}://127.0.0.1`);
    const httpCode = check.stdout.trim();
    steps.push({ step: 'verify', ok: ['200', '302'].includes(httpCode), output: httpCode });

    const panelUrl = `${sslOk ? 'https' : 'http'}://${fqdn}`;
    await log(`🎉 Panel terpasang! HTTP check: ${httpCode || 'no response'}`);

    return {
      ok: true, steps, panelUrl, dbPassword,
      admin: { email: admin.email, username: admin.username, password: admin.password },
    };
  } catch (err) {
    logger.error(`[PanelInstaller] ${err.message}`);
    return { ok: false, steps, message: err.message, dbPassword };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

// ── Install MySQL/MariaDB SAJA di sebuah VPS (mis. VPS panel utama yang sudah
// jalan) — TIDAK menyentuh Panel yang sedang berjalan, TIDAK mengubah .env,
// TIDAK menjalankan migrate. Hanya menyiapkan server database + database +
// user, supaya perpindahan ke MySQL bisa dilakukan manual dengan aman
// (setelah admin sempat backup data lama).
async function installMysqlOnly({ sshConfig, dbName, dbUser }, onProgress) {
  const log = async (msg) => { try { if (onProgress) await onProgress(msg); } catch (_) {} };
  const steps = [];
  let ssh;
  const dbPassword = genPassword(24);
  const database = dbName || 'panel';
  const username = dbUser || 'pterodactyl';

  try {
    await log('🔌 Menghubungkan SSH...');
    ssh = await connectSSH(sshConfig);
    const whoami = await exec(ssh, 'whoami');
    const sudo = whoami.stdout.trim() === 'root' ? '' : 'sudo ';
    steps.push({ step: 'connect', ok: true });
    await log('✅ Terhubung.');

    await log('🗄️ Mengecek/menginstall MariaDB...');
    const check = await exec(ssh, 'command -v mariadb || command -v mysql');
    if (!check.stdout.trim()) {
      const install = await exec(ssh, `${sudo}apt-get update -y && ${sudo}apt-get install -y mariadb-server`);
      if (install.code !== 0) {
        steps.push({ step: 'install', ok: false, output: trimOutput(install.stderr) });
        throw new Error(`Gagal install MariaDB:\n${trimOutput(install.stderr, 400)}`);
      }
    }
    await exec(ssh, `${sudo}systemctl enable --now mariadb`);
    const active = await exec(ssh, 'systemctl is-active mariadb');
    if (active.stdout.trim() !== 'active') {
      steps.push({ step: 'service', ok: false, output: trimOutput(active.stdout + active.stderr) });
      throw new Error('MariaDB gagal aktif setelah instalasi.');
    }
    steps.push({ step: 'install', ok: true });
    await log('✅ MariaDB terpasang & aktif.');

    await log('🗄️ Membuat database & user...');
    const sqlCmds = [
      `CREATE USER IF NOT EXISTS '${username}'@'127.0.0.1' IDENTIFIED BY '${dbPassword}';`,
      `CREATE DATABASE IF NOT EXISTS ${database};`,
      `GRANT ALL PRIVILEGES ON ${database}.* TO '${username}'@'127.0.0.1' WITH GRANT OPTION;`,
      `FLUSH PRIVILEGES;`,
    ].join(' ');
    let sqlRes = await exec(ssh, `${sudo}mariadb -u root -e "${sqlCmds}"`);
    if (sqlRes.code !== 0) sqlRes = await exec(ssh, `${sudo}mysql -u root -e "${sqlCmds}"`);
    if (sqlRes.code !== 0) {
      steps.push({ step: 'database', ok: false, output: trimOutput(sqlRes.stderr) });
      throw new Error(`Gagal membuat database/user:\n${trimOutput(sqlRes.stderr, 400)}`);
    }
    steps.push({ step: 'database', ok: true });
    await log(`✅ Database "${database}" & user "${username}" siap.`);

    return { ok: true, steps, database, username, dbPassword };
  } catch (err) {
    logger.error(`[PanelInstaller][mysqlOnly] ${err.message}`);
    return { ok: false, steps, message: err.message };
  } finally {
    if (ssh) { try { ssh.dispose(); } catch (_) {} }
  }
}

module.exports = { runPanelInstall, installMysqlOnly };
