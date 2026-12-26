# Audio Terrain

A 3D spectrogram built for looks rather than measurement: layered ridges of sound
rendered as terrain you can orbit, in the style of an old plotted relief map.
It is part of **Sound Labs**: the home page at `/` (with the animated background)
links to the tools: this spectrogram at `/terrain/` and [Landscape](#landscape) at
`/landscape/`.

## Running it

```bash
npm install
npm run dev
```

Then open http://localhost:5184 for the home page, or http://localhost:5184/terrain/
for the spectrogram.

## Deploying

Push to `main`. Cloudflare Workers Builds installs the dependencies and runs
`npx wrangler deploy`, which first runs the build in `wrangler.jsonc`
(`npm run build`) and then publishes `dist/` to the `audio-terrain` Worker. There is nothing to copy by hand.

The Worker is almost all static files. Its one piece of code, `worker/index.js`,
passes `/api/cop/<tile>.tif` through to the Copernicus elevation tiles for
Landscape (they send no CORS headers). `npm run dev` stands in for it with a
proxy in `vite.config.js`; `npx wrangler dev` runs the real thing on the built site.

## Using it

Drop an audio file or an image anywhere on the window (or use **Open audio / image**).
Drag to orbit, right-drag to pan, scroll to zoom. `Space` plays and pauses; `P` toggles presentation mode.

### Audio

The file is analysed off the main thread with a multi-resolution STFT: wide FFT
windows where the display columns are narrow (low frequencies) and short windows
where they are wide (high frequencies), blended per column. Every slice averages
several overlapping frames, which is what keeps the surface smooth instead of
noisy. **Analysis quality** trades time for fidelity — *Ultra* uses 1024/4096/16384
point windows at 8x overlap, and is the default except on phones.

### Long files

A loaded audio file is fitted to its length. Up to about 20 seconds the defaults
are kept as they are. Past that, the ridge count and the depth of the time axis
grow with the song (gently, so a ten-minute track doesn't turn into a corridor),
each ridge is analysed as exactly its own slice of time, and anything longer than
45 seconds opens in the **Timeline** view: time runs left to right across the
screen with the bass range behind it, so the shape of the whole song reads at a
glance. A 3-minute song gets about 420 ridges over a depth of 48.

Only the ridge count, depth and view are fitted. Change any of them by hand and
it stays yours: later fits leave it alone until **Reset settings**. Live input
and images are never fitted, and switching to them returns those settings to
what they were before the file was loaded. The camera is always framed from the
terrain's actual bounds, and changing width or depth reframes it without
changing your viewing angle.

### Images

Dropping an image does two things at once: the picture becomes terrain, and it is
**always synthesized into audio automatically**, so it can be played back and
saved as a WAV without pressing anything.

**Image → Terrain from** picks which one you are looking at:

- **Image pixels** — brightness becomes height directly, the crisper of the two.
  Image x is time (the depth axis), image y is frequency, so the picture reads
  upright from the **Top down** camera view.
- **Synthesized audio** — the terrain is analysed back out of the generated
  audio, so what you see is literally what you hear.

The audio is a bank of sine partials, one per image row, log-spaced across the
frequency range. `Audio length`, `Synth dynamics` and `Synth partials` control it
and re-synthesize on change; `Min Hz` / `Max Hz` / `Frequency scale` are shared
with the analysis so the picture and its sound line up.

### Live input

**Live input → Use a microphone or input** captures an input device; **Share a tab
or system sound** opens the browser's picker so you can share a tab or your whole system
audio. The terrain then generates continuously as sound arrives, newest ridge at
the front, and you can orbit and pan while it runs.

To visualise something already playing on the machine — Spotify, a game, a video
call — use the share option and tick *share system audio*, or capture a loopback
input device ("Stereo Mix", or a virtual cable). Note that a DRM-protected source
such as the Spotify *web player* tab may come through silent; the desktop app via
system audio does not have that problem.

The live path reads two `AnalyserNode`s per column — 4096 and 16384 — and blends
them by frequency, mirroring the multi-resolution STFT the offline path uses, so
the short window keeps transients sharp while the long one resolves bass. Level is
auto-gained against a running peak, so quiet passages still fill the height range.
**Seconds on screen** sets how much time the visible terrain spans, which is also what
sets the scroll rate. Both capture APIs need a secure context (localhost or HTTPS).

### Ways to show a track

Three buttons above the transport choose how the audio is laid out over time:

- **Waterfall** (the default) shows the last few seconds, always moving, newest
  ridge at the front. **Seconds on screen** sets how many. Before you press play
  it rests on the opening seconds. With **Loop** on, the end of the track is still
  rolling away as the beginning comes in.
- **Reveal** starts empty and draws the whole track in as it plays.
- **Whole track** shows everything at once with a marker moving through it.
  **Playhead marker** turns the marker off.

On repeat, a song runs from its first sound to its last, skipping the silence at
either end, and the audio engine does the looping, so there is no gap.

An image opens as **Whole track** unless you have picked a mode yourself. Live
input is always a waterfall. You can orbit and pan freely in all of them.

Because a waterfall shows only part of the file, it raises the analysis time
resolution automatically so one window still holds a full stack of ridges. The
other two are averaged down from that same analysis, so switching is immediate. That
is capped at 4500 slices (3000 on phones), so a very long track gets a coarser
window than a short one.

### Looks and moving color

A **Preset** is a whole look: what the terrain is made of (blocks, a surface,
ridges or lines), its colors and its light. In Neon Blocks (the
default), Sunset Blocks, Ember Ridges and Neon Lines the colors move: they go through a palette and back at a steady pace,
and each row keeps the color of its own moment, so in the waterfall the colors
roll away with the sound. Each material brings the
shape, pitch scale and camera angle that suit it (`SHAPES` in `src/main.js`), except
for anything you have set by hand. **Background** sets how the backdrop joins in; *Rolling
sky* carries each color off the back of the terrain and up behind it.

### Setting previews

Hovering a setting shows pictures of what it does, drawn from your own audio.
Click a picture to use that value; sliders include the current value, so trying
an extreme can be undone. The card stays put while the pointer is on its way to
it, even when that crosses other rows (`src/explain.js`).

### Presentation mode

**Present** (or `P`) hides every control and shows only the terrain, for a
projector or a second screen. It goes fullscreen, keeps the display awake with
the Screen Wake Lock API where the browser supports it, hides the cursor after two
seconds without movement, and drops the paper grain and vignette, which only crush
shadow detail that projectors already struggle to show. `Esc` or `P` again leaves
it; `Space` still plays and pauses. Tune the look first — presentation mode shows
exactly what you set.

### Auto move

**View → Auto move** orbits the terrain while also swaying the elevation and
slowly breathing the zoom, so the view keeps changing rather than just spinning.
At the default speed it orbits once every 30 seconds; **Move speed** scales all
of it together. The motion is applied as small per-frame changes around whatever
framing you chose, eases in instead of starting abruptly, and hands the camera
back the moment you drag, resuming a couple of seconds after you let go.

### Loading

Loading names each step and a newly
loaded source draws itself in: ridges rise one after another, nearest first.
Changing a setting afterwards updates the terrain in place.

### Reset

**Reset settings** restores every look and analysis setting to its default
without unloading your source, then offers **Undo** for a few seconds — including
the camera position.

## Landscape

`/landscape/` turns a real place into sound, and is built for accuracy rather
than looks: the picture it shows is read back out of the audio, and it tells
you how far that is from the elevation data that went in.

Frame an area on the map (north stays up) and press **Hear this area**. The
result is drawn as a 3D spectrogram with Audio Terrain's own renderer
(`src/relief.js`) in a set of still looks (`src/landscape/looks.js`), one of them
**Topographic**:
time (west to east) runs into the screen and frequency (south to north) across
it, so **From the east** looks west over the land, and **Top down** is the map.
The heights drawn are the ones read back out of the audio, and the playhead
rides the ridge that is sounding, on the 3D view and on the real map at once.
**Map** switches to a flat topographic drawing, with the source data and the
difference beside it.

- **Elevation** comes in as metres, never as an image. In the US it is
  **USGS 3DEP** (1 m lidar where flown, 10 m everywhere else), read from the
  USGS image service as 32-bit floats. Elsewhere it is **Copernicus GLO-30**
  (30 m), read from cloud-optimised GeoTIFFs through the Worker, fetching only
  the parts of each tile it needs. 3DEP answers 0 outside its coverage, so
  Auto fills those cells from Copernicus and borders stay seamless.
- **The grid is square in Web Mercator**, the map's own projection, so it lines
  up with the frame cell for cell. Hillshading uses the true ground size of each
  row's cells. When the grid is finer than the data, the stats say so;
  interpolation there is bicubic and clamped, so it never invents peaks or pits.
- **Axes:** time runs west to east, frequency south (low) to north (high).
  Heights map *linearly to decibels*: the lowest land is `-Range` dB, the
  highest 0 dB. With **Sea is silent** on, 0 m and below make no sound at all.
- **Matched synthesis and analysis** (`src/landscape/dsp.js`): every row is one
  sine partial exactly on an FFT bin, at least two bins from its neighbours, so
  a Hann window keeps them apart. Every column is exactly one analysis frame.
  Amplitudes crossfade between column centres with a raised cosine, and
  synthesis undoes in advance the slight blur the analysis window adds. Each
  column's sound repeats every frame, so it is one inverse FFT per column.
- **Round trip:** the page analyses the very audio it plays, converts decibels
  back to metres and compares them with the source. A typical area comes back
  within a metre or less RMS at Standard precision and a few centimetres at High.
  **Difference** shows where the two differ.

| Control | What it does |
| --- | --- |
| Data | Auto, USGS 3DEP or Copernicus GLO-30. |
| Detail | Grid rows (one partial each). Columns follow the frame's shape. |
| Precision | Doubles the frame length per step: partials further apart, cleaner separation, twice the audio. |
| Range | Loudness range in dB from the lowest to the highest point. |
| Sea is silent | Off: the lowest point is the floor, for land below sea level. |
| Overlay | Lays the sound's own map over the real one, georeferenced. |
| Look / mode | A set of colors and light, and Ridges, Surface or Lines. |
| Ridges | How many ridges are drawn along time (the sound doesn't change). |
| Height | Vertical scale. ×1 is true scale; auto lifts flat places and shows the factor. |
| Camera | From the east, low angle, from the north, or top down. Drag to orbit. |

Data and Detail need a new capture. Precision, Range and Sea re-voice the
current area at once. **Save WAV** exports 16-bit, 48 kHz audio.

Credits: USGS 3D Elevation Program; produced using Copernicus WorldDEM-30 © DLR e.V.
2010-2014 and © Airbus Defence and Space GmbH 2014-2018, provided under
COPERNICUS by the European Union and ESA; basemaps by OpenTopoMap and
OpenFreeMap, map data © OpenStreetMap contributors.

## Controls worth knowing

Most controls live under **Advanced**; the panel itself keeps only the ones that
change the picture a lot.

| Control | What it does |
| --- | --- |
| Ridge count | How many ridges are *drawn*, independent of the analysis. |
| Ridge depth | How far each ridge hangs below its own crest. 0 extrudes it to the floor. |
| Quiet detail | dB below the peak that maps to the floor. Lower = only the loud parts. |
| Treble lift | dB per octave lift on high frequencies, to counter music's natural rolloff. |
| Contrast | Gamma on the heights. Above 1 flattens the quiet parts. |
| Cast shadows | Terrain self-shadowing, marched toward the light in the vertex shader. |
| Rim light | Grazing-angle sheen that picks crests out of the mass. |
| Made of | Surface (continuous mesh), Blocks, Ridges, Lines (Joy Division). |
| Blocks across | How many blocks span the pitch range. |
| Soft edges | How gradually the left and right sides come down to the ground. |
| Render quality | Supersampling multiplier for crisper edges. |
| Frequency detail | Columns across the frequency axis (Advanced). |

## How it is put together

Heights live in a float texture rather than in vertex attributes. That is what
makes the waterfall cheap — scrolling is one uniform instead of re-uploading the
mesh — and it lets the drawn ridge count differ from the analysis resolution,
with smooth interpolation between slices.

The mesh itself is one strip, drawn once per ridge (instanced), so changing the
ridge count is a draw count rather than a new mesh. The ridges are drawn nearest
first, which lets the depth test skip the hidden ones before they are shaded,
and a frame is only drawn when something changed: a still terrain costs the
graphics card nothing.

Four things keep a full-length song workable:

- **One analysis serves every display.** It is done once, finely enough for the
  waterfall, and averaged down for the others.
- **It is shared between cores.** Slices don't depend on each other, so the worker
  hands them out in chunks to up to six copies of itself.
- **Frames per slice are capped at 10.** Averaging 60+ FFT frames per slice looks
  identical and costs six times as much.
- **Shaping runs in the worker** against a matrix that stays there, so dragging a
  slider never blurs millions of cells on the main thread, and nothing large is
  copied between threads.

A 4-minute track measures about 3s to load and analyse on a 12-thread laptop, and orbits at
60fps on integrated graphics.

- `index.html`, `src/home/` — the Sound Labs home page: animated background,
  the Audio Terrain card's pixel dissolve and the Landscape card's contours
- `landscape/index.html`, `src/landscape/` — Landscape: `dem.js` (elevation),
  `geo.js` (Web Mercator arithmetic), `dsp.js` (matched synthesis and analysis),
  `render.js` (topographic drawing), `sound.worker.js` (runs those three off the
  main thread), `main.js` (map, playback)
- `worker/index.js` — the Copernicus tile pass-through
- `privacy/`, `terms/`, `credits/`, `src/legal/` — the site information pages. Update Privacy whenever
  the site starts contacting a new service or saving something new. The contact address is
  `CONTACT_EMAIL` in `vite.config.js`
- `licenses.js` — writes `/licenses.txt` from the installed libraries at build time
- `src/shared/` — what both tools use: the FFT (`fft.js`), the frequency axis
  (`freq.js`), small helpers (`util.js`), the level-meter label scramble and the
  scanline wipe between pages
- `public/wipe-in.js` — covers a page before first paint when it is reached through the wipe
- `terrain/index.html` — the spectrogram page
- `public/_headers` — security headers applied to every response
- `src/analysis.worker.js` — multi-resolution STFT, shaping, additive synthesis
- `src/relief.js` — Three.js scene, geometry and the relief shader
- `src/blocks.js` — the terrain as a grid of blocks
- `src/glsl.js` — shader code both share: heights, edges, moving color, backdrop
- `src/live.js` — live capture and the real-time dual-analyser spectrum
- `src/shape.js` — image sampling (canvas-bound, so it stays on the main thread)
- `src/presets.js` — look presets and palettes
- `src/main.js` — UI, sources, playback
