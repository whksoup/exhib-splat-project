import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { parseCount, parseSogLodArgs, planSogLod, lodCounts } from '../sog-lod.mjs';

test('parseCount accepts plain counts and k / M suffixes', () => {
  assert.equal(parseCount('4000000'), 4_000_000);
  assert.equal(parseCount('4M'), 4_000_000);
  assert.equal(parseCount('1.5m'), 1_500_000);
  assert.equal(parseCount('512k'), 512_000);
  assert.equal(parseCount('0'), null);
  assert.equal(parseCount('lots'), null);
});

test('parseSogLodArgs defaults to SH 1 and 4M / 1M coarser levels', () => {
  const { opts, errors } = parseSogLodArgs(['in.ply', '--out', 'o']);
  assert.deepEqual(errors, []);
  assert.equal(opts.sh, 1);
  assert.deepEqual(opts.levels, [4_000_000, 1_000_000]);
});

test('parseSogLodArgs rejects levels that do not shrink and bad SH', () => {
  assert.match(parseSogLodArgs(['in.ply', '--out', 'o', '--levels', '1M,4M']).errors.join(), /smaller/);
  assert.match(parseSogLodArgs(['in.ply', '--out', 'o', '--sh', '4']).errors.join(), /--sh/);
  assert.match(parseSogLodArgs(['--out', 'o']).errors.join(), /source/);
  assert.match(parseSogLodArgs(['in.ply']).errors.join(), /--out/);
});

test('planSogLod: a .ply source is level 0; coarser levels decimate the level above', () => {
  const w = path.join('w');
  const { steps, files, meta } = planSogLod({ source: 'src.ply', out: 'out', levels: [4e6, 1e6], sh: 1 }, w);
  assert.deepEqual(files, ['src.ply', path.join(w, 'l1.ply'), path.join(w, 'l2.ply')]);
  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0].args, ['-w', 'src.ply', '-H', '1', '--decimate', '4000000', path.join(w, 'l1.ply')]);
  assert.deepEqual(steps[1].args.slice(0, 2), ['-w', path.join(w, 'l1.ply')]);
  const pack = steps[2].args;
  assert.deepEqual(pack.slice(-1), [meta]);
  assert.deepEqual(pack.slice(1, 5), ['src.ply', '-H', '1', '-l']);
  assert.equal(pack.filter((a) => a === '-l').length, 3);
});

test('planSogLod: a streamed SOG source is read back at level 0 first', () => {
  const { steps } = planSogLod({ source: 'model/lod-meta.json', out: 'out', levels: [1e6], sh: 1, adaptive: true, chunkExtent: 2, gpu: 'cpu' }, 'w');
  assert.deepEqual(steps[0].args, ['-w', '-g', 'cpu', 'model/lod-meta.json', '-L', '0', '-H', '1', path.join('w', 'l0.ply')]);
  assert.ok(steps[1].args.includes('--decimate-adaptive'));
  assert.deepEqual(steps[2].args.slice(0, 5), ['-w', '-g', 'cpu', '--lod-chunk-extent', '2']);
});

test('lodCounts sums each level over the tree', () => {
  const meta = { tree: { children: [{ lods: { 0: { count: 10 }, 1: { count: 3 } } }, { lods: { 0: { count: 5 }, 1: { count: 2 } } }] } };
  assert.deepEqual(lodCounts(meta), { 0: 15, 1: 5 });
});
