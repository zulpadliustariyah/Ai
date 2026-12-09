'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { png, text } = require('../services/receipts');

const cards = [
  ['subslow', 'VPS SUBSLOW', 'STARTER CLOUD', 'Mulai Rp5.000', 'Garansi 1 hari / 1 replacement', '#57ECD0', '#137A8E', 'server'],
  ['medium', 'VPS MEDIUM', 'BUSINESS CLOUD', 'Siap untuk beban harian', 'Garansi 7 hari / 2 replacement', '#71BCFF', '#255BE0', 'server'],
  ['ultra', 'VPS ULTRA', 'PREMIUM CLOUD', 'Untuk kebutuhan lebih besar', 'Garansi 30 hari / 3 replacement', '#CFB0FF', '#7846E5', 'server'],
  ['panel', 'GAME PANEL', 'GAME HOSTING', 'Kelola server game', 'Pilih paket sesuai kebutuhan', '#FFD095', '#D6683F', 'panel'],
  ['services', 'CLOUD SERVICES', 'MARKETPLACE', 'Layanan dalam satu katalog', 'Jelajahi paket yang tersedia', '#8BF4E0', '#087A80', 'cloud'],
  ['dns', 'DOMAIN & DNS', 'DNS CONTROL CENTER', 'Hubungkan domain ke VPS', 'Kelola zona dan record DNS', '#FFC0E9', '#9B419E', 'dns'],
  ['rdp', 'RDP LINUX', 'REMOTE DESKTOP', 'Desktop Ubuntu + Xfce', 'Akses lewat terowongan SSH', '#D2F49F', '#528B3A', 'panel'],
];

const geometry = {
  server: `
  <g fill="url(#card)" stroke="url(#stroke)" stroke-width="2" transform="translate(0,0)">
  <path d="M50 78 176 12 314 77 188 145Z"/><path d="M50 78v56l138 73v-62Z"/><path d="M314 77v56l-126 74v-62Z"/>
  <path d="M50 149v49l138 73v-49Z"/><path d="M314 149v49l-126 73v-49Z"/>
  <path d="M50 210v49l138 73v-49Z"/><path d="M314 210v49l-126 73v-49Z"/>
  <path d="m88 78 89-45 96 44-86 46Z" opacity=".65"/>
  </g>
  <g fill="var(--a)"><circle cx="78" cy="126" r="5"/><circle cx="78" cy="188" r="5"/><circle cx="78" cy="248" r="5"/></g>
  <g fill="none" stroke="var(--a)" stroke-width="4" stroke-linecap="round" opacity=".65"><path d="m111 141 43 23m-43 32 43 23m-43 38 43 23"/></g>`,
  panel: `<rect x="29" y="45" width="294" height="216" rx="26" fill="url(#card)" stroke="var(--a)" stroke-width="2"/>
  <path d="M29 98h294M98 261v44h157m-35-44v44" fill="none" stroke="var(--a)" stroke-width="5"/>
  <circle cx="57" cy="72" r="4" fill="var(--a)"/>
  <path d="M115 175c0-31 16-44 60-44s61 13 61 44c0 25-21 37-44 14h-34c-24 22-43 11-43-14Z" fill="#121D34" stroke="var(--a)" stroke-width="3"/>
  <path d="M144 151v26m-13-13h26" stroke="var(--a)" stroke-width="4" stroke-linecap="round"/><circle cx="211" cy="155" r="4" fill="var(--a)"/><circle cx="201" cy="169" r="4" fill="var(--a)"/>`,
  cloud: `<g stroke="var(--a)" stroke-width="3" fill="url(#card)">
  <path d="M90 227c-28 0-47-22-47-47 0-30 18-47 46-52 7-37 40-64 82-64 53 0 83 33 89 72 28 0 49 19 49 45 0 29-22 46-48 46Z"/>
  <path d="M176 227v56m-81-56v40h-31m195-40v40h31" fill="none"/>
  <circle cx="176" cy="293" r="10"/><circle cx="55" cy="267" r="10"/><circle cx="299" cy="267" r="10"/>
  </g><path d="M130 168h93m-93 24h68" stroke="var(--a)" stroke-width="5" stroke-linecap="round" opacity=".75"/>`,
  dns: `<g stroke="var(--a)" stroke-width="3" fill="none">
  <circle cx="175" cy="166" r="108" fill="url(#card)"/><ellipse cx="175" cy="166" rx="49" ry="108"/>
  <path d="M67 166h216M80 121h190M80 211h190"/>
  <path d="M247 252l61 35m-211-35-54 41m240-162 40-27m-218-26L64 48"/>
  </g><g fill="var(--a)"><circle cx="309" cy="287" r="8"/><circle cx="43" cy="293" r="8"/><circle cx="323" cy="104" r="8"/><circle cx="64" cy="48" r="8"/></g>`,
};

for (const [id, title, category, body, note, accent, deep, icon] of cards) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675" style="--a:${accent}">
  <defs>
    <linearGradient id="background" x2="1" y2="1"><stop stop-color="#081728"/><stop offset="1" stop-color="#101E37"/></linearGradient>
    <radialGradient id="halo"><stop stop-color="${deep}" stop-opacity=".78"/><stop offset="1" stop-color="${deep}" stop-opacity="0"/></radialGradient>
    <linearGradient id="card" x2="1" y2="1"><stop stop-color="${deep}"/><stop offset="1" stop-color="#142742"/></linearGradient>
    <linearGradient id="stroke"><stop stop-color="#7E98BC"/><stop offset="1" stop-color="${accent}"/></linearGradient>
    <pattern id="grid" width="42" height="42" patternUnits="userSpaceOnUse"><path d="M42 0H0V42" fill="none" stroke="#FFF" stroke-opacity=".052"/></pattern>
  </defs>
  <rect width="1200" height="675" fill="url(#background)"/><rect width="1200" height="675" fill="url(#grid)"/>
  <circle cx="902" cy="336" r="353" fill="url(#halo)"/><rect x="32" y="32" width="1136" height="611" rx="38" fill="none" stroke="#CBEAFF" stroke-opacity=".19"/>
  <path d="M70 115V74h62m996 488v39h-64" stroke="${accent}" stroke-width="4" fill="none"/>
  <circle cx="884" cy="347" r="209" fill="none" stroke="${accent}" stroke-opacity=".22" stroke-dasharray="9 9"/>
  <circle cx="884" cy="347" r="175" fill="none" stroke="${accent}" stroke-opacity=".24"/>
  <g transform="translate(708 166)">${geometry[icon].replaceAll('var(--a)', accent)}</g>
  <circle cx="1016" cy="182" r="6" fill="${accent}"/><circle cx="755" cy="504" r="5" fill="${accent}"/>
  ${text(91, 150, 'APXID', { bold: true, size: 37, color: accent })}
  ${text(91, 179, 'ENTERPRISE CLOUD', { size: 16, color: '#B3C6D8' })}
  <rect x="91" y="228" width="270" height="45" rx="22.5" fill="#183142" stroke="${accent}" stroke-opacity=".38"/>
  ${text(225, 257, category, { size: 17, color: accent, bold: true, anchor: 'middle' })}
  ${text(86, 360, title, { size: 64, bold: true })}
  ${text(91, 425, body, { size: 29, color: '#C5DAEC' })}
  <rect x="90" y="488" width="6" height="47" rx="3" fill="${accent}"/>
  ${text(113, 520, note, { size: 22, color: '#B3C6D8' })}
  ${text(91, 599, 'APXID / TELEGRAM CLOUD STORE', { size: 15, color: '#8DA9C5', bold: true })}
  </svg>`;
  fs.writeFileSync(path.resolve(__dirname, '../assets/cloud', id + '.png'), png(svg));
}
