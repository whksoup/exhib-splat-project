# Fine-chunk streaming pilot, Oculus (2 Dec 2026)

First pass of the radial loader (viewer-v2 `src/fineStream.ts`, config `public/configs/oculus-fine.json`).
Model: the deployed InsideCameras-LOD3-SH1 (17.2M / 4M / 1M, SH1), served from the exhibition site's
`dist/splat/models` through the dev server's `/exhib/` mount. Viewer base: 50161c7 (integration branch,
before the crouch edits).

## Run it

    cd viewer-v2
    npx vite --port 5190
    # http://localhost:5190/?config=configs/oculus-fine.json&embedded=1&space=b2

URL knobs: `fineEnter=` / `fineExit=` (metres), `fineFrontier=` (new chunk files in flight),
`fineFar=none|sparse`, `fineBoxes=1`, `fineHud=0`, `fine=0` (stock GSL selection). Keys: `[` `]`
radius, `\` far none/sparse, `B` leaf boxes.

## How it works

GSL 1.4.0 asks its worker which leaves to draw at which level (`loader.selectLod`). The pilot answers
that call itself: leaves whose bounds are within `enterM` of the visitor get L0, nearest first, with at
most `frontier` new chunk files outstanding, so detail spreads outwards from the visitor. Leaves leave
the set past `exitM` and GSL fades them out and frees them after its cooldown. GSL is told each leaf
only has L0 (or L2 + L0 in sparse mode), so its cold-start rule ("load the coarsest level first") loads
L0 directly. Nothing in node_modules is changed.

Far room: the baked floor (floor.glb) plus the exhibition's Oculus Clean model
(`dist/assets/oculus-clean/building.glb`), mapped into the splat frame with the inverse of the site's
b2 `toExhibition` and lowered 0.32 units (2.4 m) so its floor meets the splat floor. Drawn as an unlit
ghost that fades in 40–60 m from the camera.

## First results (localhost, no throttling, desktop Chrome, 1600x900)

- Spawn 14 m from Mimus: 0 L1/L2 requests with `far=none`. 15–16 L0 files, ~116–123 MB, 28–29 leaves,
  7.7–8.0M splats once settled (the 8M `maxSplats` cap stops it). Chunk-ready median 170–230 ms locally.
- `shots/radial-*.jpg`: floor.glb + shell at 1 s, L0 patches arriving outwards.
- `shots/close-A/C/D-10s.jpg`: candidate close views of Mimus.

`shots.mjs` drives a fresh Chrome profile over CDP (cache off) and logs the pilot's stats.

## Update (ka, 2 Dec): radius 2 m in / 8 m out, shell only where nothing is loaded

The shell now draws before the splats and is masked by a 256x256 top-down coverage texture of the
leaves currently drawing (any level), so it never shows through loaded capture. The distance fade is
off. From the Mimus spawn: 7 leaves, 4 L0 files, 32 MB, 2.0M splats, 0 L1/L2 requests
(`shots/r2-*.jpg`).

## Update (ka, 2 Dec): floor-plane distance, no shell, floor loads with the leaves

Leaf distance is now measured in XZ only (eye height is fixed). The Oculus Clean shell is removed from
the config. floor.glb uses the "reveal" style: drawn only under leaves that currently draw splats,
from the same coverage mask. Spawn: 8 leaves, 5 L0 files, 40 MB, 2.2M splats, 0 L1/L2
(`shots/r3-*.jpg`). No load-in animation of our own: the only transition is GSL's stock 200 ms
opacity fade per leaf (fadeDurationMs default; `?gslFade=0` makes it instant).

## Specs check: stock vs fine (2 Dec, `specs.mjs`, results in `specs/results.json`)

Same scripted 44 s walk for both (teleported every frame, 2.2 m/s): 4 s at spawn, approach to the Mimus
close view, 3 s dwell, walk 32 m into the room, 0.5 s 180° turn, walk back, 5 s dwell. Stock = the
same viewer with `?fine=0` (deployed behaviour: desktop budget 17.2M, 10 s cooldown, floor always
shown). Fresh Chrome profile per run, cache off, localhost (no throttling), 1600x900, DPR 1, vsync 60 Hz.
3 runs each, alternating; runs were near-identical, medians below.

| | stock | fine | change |
|-|-|-|-|
| Downloaded, whole walk | 257.8 MB | 118.1 MB | -54% |
| Downloaded by the close view (8.3 s) | 46.2 MB | 39.6 MB | -14% |
| Splats drawn, peak / median | 9.7M / 4.2M | 3.3M / 2.2M | -66% / -47% |
| GPU frame time p50 / p95 (timestamp queries) | 2.88 / 3.67 ms | 0.98 / 2.42 ms | -66% / -34% |
| GPU resident (splat data) peak | 923 MB | 311 MB | -66% |
| CPU resident peak / JS heap peak | 1942 / 1654 MB | 651 / 566 MB | -66% |
| Frame time p50 / p95 / p99 | 16.7 / 16.8 / 16.9 ms | same | vsync-capped |
| Frames over 50 ms | 12 | 11 | |
| L1/L2 requests | n/a | 0 | |

Close view at 8.3 s is pixel-identical between the two (`specs/*-close.jpg`). Not covered: throttled
bandwidth (time to sharp detail), a phone, and the visual cost (stock shows the whole room, fine shows
only ~8 m around the visitor).

## Update (ka, 2 Dec): load-in treatments and a sparse-point far field (`src/fineAnim.ts`)

Default now `far: "sparse"`, `anim: "grow"`, `pointScale: 0.15`. Coarse L2 leaves draw with splats
scaled to 15%, so the far room reads as sparse points (they write no floor). When a leaf enters the
fine radius its L0 replaces the points with the chosen treatment (`?fineAnim=` or key N; R replays):

- grow: the L0 batch starts at point size and swells to full splats over 1.1 s (sparse to dense).
- ripple: L0 shows inside a sphere expanding from the visitor over 1.2 s (SplatEdit SDF), while the
  points fade out over 0.6 s.
- dissolve: 450 ms opacity crossfade. instant: no transition.

Splat size is per chunk-file batch: GSL scales splats by the object's world scale (`objectLnScale`);
the pilot adds `mesh.userData.fineScale` to it by wrapping the accumulator's prepareUniforms at
runtime (node_modules untouched). Size and ripple therefore play per file (2-3 leaves) when its batch
first appears; a leaf added later to a batch already on screen only gets the opacity fade.
`cast.mjs` records CDP screencast frames (casts/<name>/) for checking a treatment frame by frame.

## Update (ka, 2 Dec): region groups, pulse reveal, sparse dots (`src/finePulse.ts`, default)

`mode: "region"`: leaves are grouped into 8 regions (LoD-tree subtrees at depth 3). The visitor is in
the region of the tightest leaf whose floor footprint holds them; that region loads at L0, and a
region left behind stays until the visitor is 8 m (`exitM`) from it. A region's L0 stays hidden until
all its leaves have arrived, then a ring expands over the floor from the visitor at 14 m/s (cylinder
SDF edit on each L0 batch), revealing splats and the floor; each leaf's dots fade as the ring passes
its centre. Unloaded space: a second GSL stream draws every unrevealed leaf at L2 with splats at 5%
size and 80% opacity (sparse dots). The old distance mode stays available with `?fineMode=radius`.
`sheet.mjs` turns a cast into a contact sheet (`frames/pulse-*-sheet.png`).

## Update (ka, 2 Dec): blue shimmer load-in (default `void: "grid"`, `pulseMs: 600`)

Following ka's written description of a game's load-in (blue instead of gold). Unloaded space is a
dark blue void (scene background) with a regular grid of tiny points on the floor plane, 2 m apart
out to 300 m, bobbing gently (instanced octahedra, TSL sine waves over the grid indices). A region's
reveal sweeps in 0.6 s: the ring edge is roughened with noise on the floor and grid, and carries a
blue shimmer (splats: a multiply tint in a 1.5 m band via two cylinder SDF edits, the inner one
cancelling the tint; floor/grid: a blue band in their shaders). Grid points vanish where the capture
is drawn. The coverage mask now has two channels: red = finished regions, green = regions being
revealed (the ring decides in the shader). `?finePulseMs=3000` slows the sweep for inspection;
`?fineVoid=coarse` brings back the coarse-dot field. `frames/blue-*-sheet.png`.

## Update (ka, 2 Dec): sparse point cloud plus a matching floor grid (default `void: "cloud"`)

Unloaded space shows the coarse point cloud of every unrevealed leaf (walls, columns, exhibits: the
second stream at 5% splat size, 80% opacity) together with the floor grid restyled to match it
(1.5 m spacing, 3.5 cm points, neutral grey-white at 55%, a gentler bob), over the dark blue void.
`?fineVoid=grid` / `coarse` give either layer alone. `frames/cloud-*.{jpg,png}`.

Load-in speed: `animSpeed` (`?fineAnimSpeed=`, default 0.5 since ka asked for half speed) divides the pulse
sweep (600 ms at speed 1, so 1.2 s), the L0 fade (150 ms -> 300 ms) and the point-cloud fade (350 ms -> 700 ms).

## Update (ka, 2 Dec): look-ahead loading (`prefetchM`, `?finePrefetch=`, default 8 m)

Any region found under the visitor or under points on rings 4 m and 8 m around them starts loading
and pulses in when ready; a region stays until no longer found within prefetchM + exitM. On the
spawn -> room-centre walk (32 m in 8 s): with 0 m, regions 4 and 1 finished loading 1.5 s and 1.5 s
after the visitor entered them; with 8 m, region 4 was already shown at spawn and region 1 was shown
1.2 s before the visitor entered it. Spawn cost: 8 files / 62 MB instead of 4 / 29 MB.

## Update (ka, 2 Dec): world-space tessellation build-in (`src/fineTess.ts`, default `build: "tess"`)

Each region builds in triangles before its splats arrive. Source: the coarse L2 cloud the dots stream
already decodes (read with SplatMesh.forEachSplat). One in three splats with opacity > 0.2 becomes a
triangle (265k in total, capped at 300k) centred on it, lying in the plane of its two largest axes,
18-60 cm across, in its colour, grouped per leaf. When a region activates, each triangle starts after
its floor distance at 20 m/s plus up to 0.6 s for being off to the side or behind (both divided by
animSpeed), unfolds from its centre (spin, scale, lift off the surface) with a blue edge, then
settles to its colour. The region's pulse now waits at least `minBuildMs` (1.5 s at speed 1, so 3 s)
after activation; when the ring reaches a leaf its triangles fade out under the splats. One
InstancedMesh, per-triangle data in instanced attributes, positions in the vertex shader, drawn
before the splats with no depth write. `?fineBuild=none` turns it off.

Cost on the 44 s specs walk (region mode, 1 run each): GPU 2.82 ms p50 / 3.54 p95 with triangles vs
2.62 / 4.00 without; same bytes (199 MB, the triangles reuse loaded data); JS heap peak 1.5 GB vs
1.25 GB (harvest temporaries). `frames/tess-*`.

## Update (ka, 2 Dec): P debug panel, triangles between real cloud points, pulse and triangles separated

- Triangles now connect real cloud points: from a seed, two neighbours roughly `spanM` away (and
  `spanM` from each other), found with a spatial hash per leaf, colour = mean of the three. Leaf
  points (opacity > 0.2, ~795k) are cached once, so changing the span or count rebuilds instantly.
  A larger span draws between farther-apart points (bigger triangles, more closed surfaces).
- P opens a debug panel (`src/fineDebug.ts`, controls in embedMain `fineControls`): replay load-in;
  load-in speed, pulse sweep, minimum build before the pulse; blue shimmer on/off (independent of the
  triangles); triangles on/off, blue triangle edges, span, count, build front speed, delay behind,
  unfold time, opacity; point cloud dot size/opacity, floor grid on/off; look-ahead and keep-loaded
  distances. Values are live, not saved.
- `RegionPulse.replay()` forgets all regions so the current ones load in again from cache.
`frames/debug-panel.jpg`, `frames/tess-span-1.2m-sheet.png` (replay with 1.2 m span, shimmer off).

## Update (ka, 2 Dec): triangles construct the chunk (splats follow the same front)

With triangles on, the region's splat reveal is coupled to the build: one front, a circle centred
`buildSpeed * behindS / 2` ahead of where the visitor stood and looked at activation, growing at the
build speed. Triangles reach a point at activation + behindS/2 + distance / speed; splats reach it
`splatLagS` (0.9 s at speed 1) later, and not before the region's detail has loaded, and each
triangle fades exactly as the splat front reaches it. The old player-centred pulse (and minBuildMs)
only applies with triangles off. Panel: "Lead ahead of you" and "Splats trail triangles by".
`frames/tess-construct-sheet.png` (shimmer off, as ka runs it).

## Update (ka, 2 Dec): presets; "density" (sparse to dense from real levels) is the default

ka: the triangles are generated, not drawn (the capture has no topology), so the reconstruction reads
as artificial. Presets (`?finePreset=`, or the P panel's switch buttons, which reload):

- `density` (default, `src/fineDensity.ts`): every point shown is a real splat centre, and the
  point count rises along one front at the triangle preset's speed: the coarse cloud as tiny dots
  (~1M in the room) -> the mid level (L1, ~4M) as points at 10% size -> optionally L1 at full size
  -> full detail (L0, ~17M). Each step is its own GSL stream revealed behind a cylinder SDF front
  (shows inside its front, hides inside the next); the dots hide inside the first front; the last
  front is the coupled pulse, so the floor and dots follow it. Shimmer off by default.
- `triangles`: the previous turn's look, kept for stakeholder review: triangle build (span 0.4 m)
  with the splats following the same front, blue shimmer on.

Specs walk (1 run each): density 256 MB vs triangles 199 MB (+57 MB: the L1 files), GPU 2.62 / 3.41
ms (p50 / p95) vs 2.82 / 3.54, GPU memory 812 vs 668 MB, CPU 1.69 vs 1.39 GB. `frames/density-sheet.png`.

## Evaluation (ka, 2 Dec): sparse to dense radially around the visitor, with a fading trail

Idea: full detail inside a circle around the visitor, the mid level as points in a wider ring, dots
beyond; where the visitor has been, a trail of circles (one per path sample) shrinks away after a
delay, so detail de-densifies behind them. Fronts = cylinder SDF edits, now moving every frame.

Measured (`trailcost.mjs`, density preset at spawn, 5.27M splats drawn, an N-cylinder edit on every
full-detail and dots batch, all cylinders moved every frame; this PC = RTX 5080, so far above the
mid-range target):

| cylinders (trail samples) | 0 | 1 | 6 | 12 | 24 | 48 |
|-|-|-|-|-|-|-|
| GPU ms p50 | 2.82 | 2.82 | 2.88 | 2.95 | 3.15 | 3.60 |

About +0.016 ms per cylinder per 5M splats. A 10 s trail sampled every 2 m is ~12 cylinders per
layer (about +0.15 ms here). Rough scaling by GPU throughput (estimates, not measured): RTX 3060-class
~4x slower (baseline ~11 ms, trail +0.6 ms), GTX 1650 / Iris Xe-class 15-25x slower (the baseline
alone, 40-70 ms, already misses 60 fps before any trail). So the trail itself is cheap; the splat
count is what decides lower-end performance.

## Update (ka, 2 Dec): third preset "radial" (radial trail, `src/fineTrail.ts`)

`?finePreset=radial` (or the panel's switch). Floor circles: one at the visitor and one per trail
sample (every 2 m), each holding full size for 6 s then shrinking away over 4 s. Full detail inside
8 m of a circle, the mid level as points (10% size) inside 20 m, coarse dots beyond; the floor shows
inside the full circles. Reveals: cylinder SDF unions (L0 shows inside full circles; L1 shows inside
points circles and hides inside full ones; dots hide inside points circles), 0.8 m soft edge. Loading
follows the circles (+6 m look-ahead on the visitor's own), via FineStream.selectionHook; the fine
stream runs in radius mode with its own selection replaced. Panel: radii, look-ahead, point size,
softness, trail hold / fade / spacing / max samples, dots, grid.

Specs walk (1 run): radial 229 MB vs density 256 MB, GPU 2.42 / 3.47 ms (p50 / p95) vs 2.62 / 3.34,
median splats drawn 8.3M vs 5.8M (the trail keeps more loaded), GPU memory 869 vs 812 MB.
`frames/radial-trail-sheet.png`: walk spawn -> room centre, turn back at 10.5 s, trail fades by ~20 s.

## Update (ka, 5 Dec): the radial preset becomes a brush

The visitor is a brush: its centre sits 2 m ahead along the view; everything within its radius is
painted (dots -> mid-level points within 18 m -> full detail within 8 m, 2.5 m soft edge). Strokes
(one per 1.5 m of new ground, up to 64) are refreshed whenever the brush covers them, and fade back
to dots only once the visitor has been away from them for 8 s (then over 5 s), so the space
immediately around the visitor never unloads. Chunk arrivals fade in over 500 ms and loading looks
10 m ahead, so detail no longer appears chunk by chunk. Panel: brush ahead, edge softness, chunk
fade-in, fade-by-cover vs fade-by-age, stroke hold / fade / spacing / max. `frames/brush-sheet.png`
(walk into the room, turn back at 13 s, strokes fade around 20-22 s while the floor at the visitor stays).

## Update (ka, 5 Dec): the floor mesh shows as points too (brush preset)

`floorFx` in gsl.ts: the floor's reveal shader now dissolves like the splats. The brush paints the
coverage mask softly (red = full-detail paint, blue = points paint, soft over the brush edge). The
floor is solid where the red paint beats a per-25 cm-cell random threshold, a dense dot grid (25 cm)
where the blue paint does, and a sparse dot grid (90 cm) elsewhere; each dot takes the floor texture's
colour beneath it. Off in the other presets. `frames/floor-points-*.jpg`.
