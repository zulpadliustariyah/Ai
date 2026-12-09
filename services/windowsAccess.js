'use strict';

const { isIP } = require('node:net');

function address(meta) {
  const host = String(meta.sshHost || '');
  const user = String(meta.sshUser || '');
  const sshPort = Number(meta.sshPort || 22);
  if (!(isIP(host) || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) ||
      !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(user) || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return null;
  return { host, user, sshPort };
}

function installAccess(meta, record) {
  const target = address(meta);
  const web = Number(record.webPort);
  const rdp = Number(record.rdpPort);
  if (!target || ![web,rdp].every(port => Number.isInteger(port) && port > 0 && port <= 65535)) return '';
  if (!meta.privateConsole) {
    const hostname = isIP(target.host) === 6 ? `[${target.host}]` : target.host;
    return `Konsol: http://${hostname}:${web}\nRDP setelah Windows selesai: ${hostname}:${rdp}`;
  }
  return [
    'Jalankan perintah ini di terminal, lalu biarkan koneksi tetap terbuka:',
    `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18006:127.0.0.1:${web} -L 127.0.0.1:13389:127.0.0.1:${rdp} -p ${target.sshPort} ${target.user}@${target.host}`,
    'Konsol pemasangan langsung: http://127.0.0.1:18006',
    'Setelah Windows selesai, buka klien RDP ke 127.0.0.1:13389.',
  ].join('\n');
}

module.exports = { address, installAccess };
