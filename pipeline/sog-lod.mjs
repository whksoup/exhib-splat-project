#!/usr/bin/env node
// Build a multi-level streamed SOG (splat-transform lod-meta.json) from one
// splat file, at a capped SH degree. Gaussian Splat Lite's SogStreamScheduler
// loads the coarsest level of every chunk first and refines towards the camera,
// so a viewer draws within seconds instead of waiting for the whole finest level.
//
//   node pipeline/sog-lod.mjs <source> --out <dir> [options]
//
// <source> is the finest level: a .ply (best: lossless, full SH), a .sog, or an
// existing lod-meta.json (level 0 is read back with -L 0). Coarser levels are
// decimated from the level above, so each one is made from the best data
// available. Nothing outside --out and --work is written.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { splatTransformInfo } from './transform.mjs';

export const SOG_LOD_USAGE = `Usage:
  node pipeline/sog-lod.mjs <source.ply|.sog|lod-meta.json> --out <dir> [options]

Options:
  --out <dir>            Output folder (lod-meta.json + chunk folders + lod-build.json). Required.
  --levels <n,n,...>     Splat counts of the coarser levels, finest first. Default 4000000,1000000.
                         Suffixes k / M are accepted (4M,1M).
  --sh <0-3>             Spherical-harmonic bands kept in every level. Default 1.
  --adaptive             Decimate by local error (--decimate-adaptive) instead of uniformly:
                         better on mixed-scale interiors, slower and needs more memory.
  --chunk-extent <n>     --lod-chunk-extent in scene units (splat-transform default 16).
  --chunk-count <k>      --lod-chunk-count in thousands of splats (default 512).
  --work <dir>           Folder for the intermediate level .ply files (default: a temp folder).
  --keep-work            Keep the intermediate .ply files.
  --viewer-json <file>   viewer.json to copy beside the output (default: the source folder's, if any).
  --gpu <n|cpu>          splat-transform -g: GPU adapter index, or cpu (slower; for machines without WebGPU).
  --overwrite            Replace an existing output folder.
  --dry-run              Print the splat-transform commands and exit.
  -h, --help             Show this help.`;

const COUNT_RE = /^(\d+(?:\.\d+)?)([kKmM]?)$/;

export function parseCount(text) {
  const m = COUNT_RE.exec(String(text).trim());
  if (!m) return null;
  const n = Math.round(Number(m[1]) * ({ k: 1e3, K: 1e3, m: 1e6, M: 1e6 }[m[2]] ?? 1));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseSogLodArgs(argv) {
  const o = {
    source: null, out: null, levels: [4_000_000, 1_000_000], sh: 1, adaptive: false,
    chunkExtent: null, chunkCount: null, work: null, keepWork: false, viewerJson: null, gpu: null,
    overwrite: false, dryRun: false, help: false,
  };
  const errors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.startsWith('--') ? a.split('=')[0] : a;
    const value = () => {
      const eq = a.indexOf('=');
      if (a.startsWith('--') && eq > 0) return a.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined) { errors.push(`${a} needs a value`); return null; }
      return v;
    };
    switch (flag) {
      case '-h': case '--help': o.help = true; break;
      case '--out': o.out = value(); break;
      case '--levels': {
        const v = value();
        if (v === null) break;
        const counts = v.split(',').map(parseCount);
        if (counts.some((n) => n === null)) errors.push(`--levels wants counts like 4000000,1000000 or 4M,1M, got "${v}"`);
        else if (counts.some((n, j) => j > 0 && n >= counts[j - 1])) errors.push('--levels must get smaller from finest to coarsest');
        else o.levels = counts;
        break;
      }
      case '--sh': {
        const v = value();
        if (v !== null && !/^[0-3]$/.test(v)) errors.push(`--sh wants 0, 1, 2 or 3, got "${v}"`);
        else if (v !== null) o.sh = Number(v);
        break;
      }
      case '--adaptive': o.adaptive = true; break;
      case '--chunk-extent': {
        const v = Number(value());
        if (!(v > 0)) errors.push('--chunk-extent wants a positive number'); else o.chunkExtent = v;
        break;
      }
      case '--chunk-count': {
        const v = Number(value());
        if (!(Number.isInteger(v) && v > 0)) errors.push('--chunk-count wants a positive whole number (thousands)'); else o.chunkCount = v;
        break;
      }
      case '--work': o.work = value(); break;
      case '--keep-work': o.keepWork = true; break;
      case '--viewer-json': o.viewerJson = value(); break;
      case '--gpu': {
        const v = value();
        if (v !== null && !/^(\d+|cpu)$/.test(v)) errors.push(`--gpu wants an adapter index or cpu, got "${v}"`);
        else o.gpu = v;
        break;
      }
      case '--overwrite': o.overwrite = true; break;
      case '--dry-run': o.dryRun = true; break;
      default:
        if (a.startsWith('-')) errors.push(`unknown option ${a}`);
        else if (o.source) errors.push(`unexpected argument ${a}`);
        else o.source = a;
    }
  }
  if (!o.help) {
    if (!o.source) errors.push('give the source splat file');
    if (!o.out) errors.push('--out <dir> is required');
  }
  return { opts: o, errors };
}

/** True for a source read through splat-transform's streamed-SOG reader. */
const isLodMeta = (file) => path.basename(file).toLowerCase().endsWith('lod-meta.json');

/**
 * The splat-transform runs, in order. Pure: paths in, argument lists out.
 * Level 0 is the source itself when it is a .ply; otherwise it is first written
 * to work/l0.ply. Each coarser level is decimated from the level above it.
 */
export function planSogLod({ source, out, levels, sh, adaptive, chunkExtent, chunkCount, gpu }, work) {
  const steps = [];
  const g = gpu ? ['-g', String(gpu)] : [];
  let l0 = source;
  if (path.extname(source).toLowerCase() !== '.ply') {
    l0 = path.join(work, 'l0.ply');
    steps.push({ label: 'level 0 to .ply', output: l0, args: ['-w', ...g, source, ...(isLodMeta(source) ? ['-L', '0'] : []), '-H', String(sh), l0] });
  }
  const files = [l0];
  levels.forEach((count, i) => {
    const file = path.join(work, `l${i + 1}.ply`);
    steps.push({
      label: `level ${i + 1}: ${count} splats`,
      output: file,
      // Decimation must be the last action and write .ply; -H first so it works on fewer columns.
      args: ['-w', ...g, files[i], '-H', String(sh), adaptive ? '--decimate-adaptive' : '--decimate', String(count), file],
    });
    files.push(file);
  });
  const meta = path.join(out, 'lod-meta.json');
  const pack = ['-w', ...g];
  if (chunkExtent) pack.push('--lod-chunk-extent', String(chunkExtent));
  if (chunkCount) pack.push('--lod-chunk-count', String(chunkCount));
  files.forEach((f, i) => pack.push(f, '-H', String(sh), '-l', String(i)));
  pack.push(meta);
  steps.push({ label: `pack ${files.length} levels at SH ${sh}`, output: meta, args: pack });
  return { steps, files, meta };
}

/** Per-level splat counts from a lod-meta.json tree (level -> count). */
export function lodCounts(meta) {
  const counts = {};
  const walk = (n) => {
    if (n.lods) for (const [lvl, l] of Object.entries(n.lods)) counts[lvl] = (counts[lvl] ?? 0) + (l.count ?? 0);
    for (const c of n.children ?? []) walk(c);
  };
  walk(meta.tree ?? {});
  return counts;
}

function folderBytes(dir) {
  let bytes = 0;
  let files = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    bytes += fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size;
    files++;
  }
  return { bytes, files };
}

function main(argv) {
  const { opts, errors } = parseSogLodArgs(argv);
  if (opts.help) { console.log(SOG_LOD_USAGE); return 0; }
  if (errors.length) { console.error(errors.map((e) => `error: ${e}`).join('\n') + `\n\n${SOG_LOD_USAGE}`); return 2; }
  const source = path.resolve(opts.source);
  const out = path.resolve(opts.out);
  if (!opts.dryRun && !fs.existsSync(source)) { console.error(`error: ${source} does not exist`); return 2; }
  if (!opts.dryRun && fs.existsSync(out) && fs.readdirSync(out).length && !opts.overwrite) {
    console.error(`error: ${out} is not empty (pass --overwrite to replace it)`);
    return 2;
  }
  const work = path.resolve(opts.work ?? path.join(os.tmpdir(), `sog-lod-${process.pid}`));
  const plan = planSogLod({ ...opts, source, out }, work);
  const st = splatTransformInfo();
  if (opts.dryRun) {
    for (const s of plan.steps) console.log(`# ${s.label}\nsplat-transform ${s.args.join(' ')}`);
    return 0;
  }
  if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const report = {
    builtAt: new Date().toISOString(), splatTransform: st.version, source, sh: opts.sh,
    decimation: opts.adaptive ? 'adaptive' : 'uniform', requestedLevels: opts.levels, steps: [],
  };
  try {
    for (const s of plan.steps) {
      console.log(`\n== ${s.label}\nsplat-transform ${s.args.join(' ')}`);
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [st.cli, ...s.args], { stdio: 'inherit' });
      const seconds = Math.round((Date.now() - t0) / 100) / 10;
      report.steps.push({ label: s.label, args: s.args, seconds, exitCode: r.status });
      if (r.status !== 0 || !fs.existsSync(s.output)) throw new Error(`${s.label} failed (exit ${r.status})`);
    }
    const meta = JSON.parse(fs.readFileSync(plan.meta, 'utf8'));
    report.levels = lodCounts(meta);
    const viewerJson = opts.viewerJson ? path.resolve(opts.viewerJson) : path.join(path.dirname(source), 'viewer.json');
    if (fs.existsSync(viewerJson)) {
      fs.copyFileSync(viewerJson, path.join(out, 'viewer.json'));
      report.viewerJson = viewerJson;
    }
    Object.assign(report, folderBytes(out));
    fs.writeFileSync(path.join(out, 'lod-build.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(`\nWrote ${plan.meta}`);
    for (const [lvl, n] of Object.entries(report.levels)) console.log(`  level ${lvl}: ${n.toLocaleString('en')} splats`);
    console.log(`  ${report.files} files, ${(report.bytes / 1e6).toFixed(1)} MB`);
    return 0;
  } catch (err) {
    report.error = String(err.message ?? err);
    fs.writeFileSync(path.join(out, 'lod-build.json'), JSON.stringify(report, null, 2) + '\n');
    console.error(`error: ${report.error}`);
    return 1;
  } finally {
    if (!opts.keepWork) for (const f of plan.files) if (f.startsWith(work)) fs.rmSync(f, { force: true });
    if (!opts.keepWork && !opts.work) fs.rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
