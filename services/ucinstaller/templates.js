'use strict';

const cfg = require('./config');

const slug = (domain) => String(domain).replace(/[^a-z0-9]/gi, '_');

// ── Wings ─────────────────────────────────────────────────────────────────────
// Unit systemd resmi dari dokumentasi Pterodactyl.
function wingsSystemdUnit() {
  return `[Unit]
Description=Pterodactyl Wings Daemon
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
User=root
WorkingDirectory=/etc/pterodactyl
LimitNOFILE=4096
PIDFile=/var/run/wings/daemon.pid
ExecStart=${cfg.WINGS_BIN}
Restart=on-failure
StartLimitInterval=180
StartLimitBurst=30
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
}

function acmeLocation() {
  return `    location /.well-known/acme-challenge/ {
        root ${cfg.ACME_WEBROOT};
        default_type "text/plain";
        try_files $uri =404;
    }`;
}

// Fase 1: hanya HTTP + lokasi ACME, dipakai untuk validasi Let's Encrypt (webroot, tanpa downtime).
function nginxWingsAcmeConf({ domain, ipv6 }) {
  return `# Dikelola oleh UpCloud Installer Bot — fase validasi SSL
server {
    listen 80;
${ipv6 ? '    listen [::]:80;\n' : ''}    server_name ${domain};
${acmeLocation()}
    location / {
        return 404;
    }
}
`;
}

// Fase 2: reverse proxy final. upstreamTls=true → Nginx memakai HTTPS ke Wings (internal SSL).
function nginxWingsProxyConf({ domain, internalPort, upstreamTls, ipv6 }) {
  const s = slug(domain);
  const scheme = upstreamTls ? 'https' : 'http';
  const tls = upstreamTls ? `
        proxy_ssl_server_name on;
        proxy_ssl_name ${domain};
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
        proxy_ssl_protocols TLSv1.2 TLSv1.3;` : '';
  return `# Dikelola oleh UpCloud Installer Bot — reverse proxy Wings (${domain})
server {
    listen 80;
${ipv6 ? '    listen [::]:80;\n' : ''}    server_name ${domain};
${acmeLocation()}
    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
${ipv6 ? '    listen [::]:443 ssl http2;\n' : ''}    server_name ${domain};

    ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    ssl_session_cache shared:uc_wings_${s}:10m;
    ssl_session_timeout 1d;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;

    client_max_body_size 0;
    proxy_request_buffering off;
    proxy_buffering off;

    location / {
        proxy_pass ${scheme}://127.0.0.1:${internalPort};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_connect_timeout 60s;
        proxy_send_timeout 3600s;
        proxy_read_timeout 3600s;${tls}
    }
}
`;
}

function nginxWingsFileName(domain) { return `uc-wings-${slug(domain)}.conf`; }

// Hook renew: reload nginx + restart Wings HANYA untuk sertifikat domain ini.
function certbotDeployHook(domain) {
  return `#!/bin/sh
# Dikelola oleh UpCloud Installer Bot
case "$RENEWED_LINEAGE" in
  */live/${domain})
    systemctl reload nginx 2>/dev/null || true
    systemctl restart wings 2>/dev/null || true
    ;;
esac
exit 0
`;
}

// ── Panel ─────────────────────────────────────────────────────────────────────
function nginxPanelConf({ domain, ssl, phpSock, ipv6 }) {
  const fastcgi = `        location ~ \\.php$ {
            fastcgi_split_path_info ^(.+\\.php)(/.+)$;
            fastcgi_pass unix:${phpSock};
            fastcgi_index index.php;
            include fastcgi_params;
            fastcgi_param PHP_VALUE "upload_max_filesize = 100M \\n post_max_size=100M";
            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
            fastcgi_param HTTP_PROXY "";
            fastcgi_intercept_errors off;
            fastcgi_buffer_size 16k;
            fastcgi_buffers 4 16k;
            fastcgi_connect_timeout 300;
            fastcgi_send_timeout 300;
            fastcgi_read_timeout 300;
            include /etc/nginx/fastcgi_params;
        }`;
  const common = `        root ${cfg.PANEL_DIR}/public;
        index index.html index.htm index.php;
        charset utf-8;

        location / {
            try_files $uri $uri/ /index.php?$query_string;
        }

        location = /favicon.ico { access_log off; log_not_found off; }
        location = /robots.txt  { access_log off; log_not_found off; }

        access_log off;
        error_log  /var/log/nginx/pterodactyl.app-error.log error;

        client_max_body_size 100m;
        client_body_timeout 120s;
        sendfile off;

${fastcgi}

        location ~ /\\.ht {
            deny all;
        }`;
  const acme = `        location /.well-known/acme-challenge/ {
            root ${cfg.ACME_WEBROOT};
            default_type "text/plain";
            try_files $uri =404;
        }`;
  if (!ssl) {
    return `# Dikelola oleh UpCloud Installer Bot — Panel (HTTP)
server {
    listen 80;
${ipv6 ? '    listen [::]:80;\n' : ''}    server_name ${domain};
${acme.replace(/^ {8}/gm, '    ')}

${common.replace(/^ {8}/gm, '    ')}
}
`;
  }
  return `# Dikelola oleh UpCloud Installer Bot — Panel (HTTPS)
server {
    listen 80;
${ipv6 ? '    listen [::]:80;\n' : ''}    server_name ${domain};
${acme.replace(/^ {8}/gm, '    ')}
    location / {
        return 301 https://$server_name$request_uri;
    }
}

server {
    listen 443 ssl http2;
${ipv6 ? '    listen [::]:443 ssl http2;\n' : ''}    server_name ${domain};

    ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    ssl_session_cache shared:uc_panel_${slug(domain)}:10m;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;

    add_header X-Content-Type-Options nosniff;
    add_header X-XSS-Protection "1; mode=block";
    add_header X-Robots-Tag none;
    add_header X-Frame-Options DENY;
    add_header Referrer-Policy same-origin;

${common.replace(/^ {8}/gm, '    ')}
}
`;
}

function nginxPanelFileName(domain) { return `uc-panel-${slug(domain)}.conf`; }

function pteroqUnit() {
  return `[Unit]
Description=Pterodactyl Queue Worker
After=redis-server.service

[Service]
User=www-data
Group=www-data
Restart=always
ExecStart=/usr/bin/php ${cfg.PANEL_DIR}/artisan queue:work --queue=high,standard,low --sleep=3 --tries=3
StartLimitInterval=180
StartLimitBurst=30
RestartSec=5s

[Install]
WantedBy=multi-user.target
`;
}

module.exports = {
  slug, wingsSystemdUnit, nginxWingsAcmeConf, nginxWingsProxyConf, nginxWingsFileName,
  certbotDeployHook, nginxPanelConf, nginxPanelFileName, pteroqUnit,
};
