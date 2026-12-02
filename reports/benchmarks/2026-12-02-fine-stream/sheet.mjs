// node sheet.mjs <castName> [every=6] -> casts/<name>/sheet.png (frames in a 4-wide grid, labelled with time)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const [name, every = '6'] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const dir = path.join(here, 'casts', name);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort((a, b) => parseFloat(a.split('-')[1]) - parseFloat(b.split('-')[1])).filter((_, i) => i % Number(every) === 0).slice(0, 24);
const html = `<body style="margin:0;background:#000;display:grid;grid-template-columns:repeat(4,400px);gap:2px;font:14px sans-serif;color:#fff">` +
  files.map((f) => `<div style="position:relative"><img src="${f}" width="400"><span style="position:absolute;left:4px;top:2px;background:#000a">${f.split('-')[1].replace('.jpg', '')}</span></div>`).join('') + '</body>';
fs.writeFileSync(path.join(dir, 'sheet.html'), html);
const rows = Math.ceil(files.length / 4);
execFileSync('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', `--screenshot=${path.join(dir, 'sheet.png')}`,
  `--window-size=1606,${rows * 227 + 4}`, 'file:///' + path.join(dir, 'sheet.html').split(path.sep).join('/')], { stdio: 'ignore' });
console.log(path.join(dir, 'sheet.png'));
