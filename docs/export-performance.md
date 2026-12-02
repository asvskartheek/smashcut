# Export performance

How an export turns the timeline into frames, what decides its speed, and the knobs.

## Three ways to make a frame

Every output frame is classified before rendering (`server/render/fastpath.ts`), and the timeline is cut into
segments of one kind each (`planSegments` in `server/render/compose.ts`):

| kind | when | who draws it |
|---|---|---|
| **direct** | only plain footage (no fx, transform or opacity) over a solid background | one ffmpeg: decode → place → encode, no browser |
| **overlay** | plain footage under clips with normal blending | the page renders only the clips (PNG with alpha); ffmpeg lays them over footage it decodes itself |
| **page** | everything else (effects, images, transforms, motion blur, alpha output, footage inside clips…) | the renderer page (headless Chromium), as in the editor |

Inside page segments a clip can still hand its footage to ffmpeg: when the bottom layer is a clip whose only visible
`<video>` is full-frame and plainly styled, the clip hides it ("footage hole", `holeAt` in `runtime/studio.js`), the
page is captured with alpha and ffmpeg decodes the footage underneath. Every other element of the clip is classified
as above or below the video; anything uncertain falls back to the normal page frame.

```mermaid
flowchart LR
  T[timeline] --> P{kind per frame}
  P -->|direct| F1[ffmpeg: decode + place + encode]
  P -->|overlay| C1[page: clips only, PNG α] --> F2[ffmpeg: footage + overlay + encode]
  P -->|page| C2[page: everything] --> H{footage hole?}
  H -->|yes| F2
  H -->|no| F3[ffmpeg: encode JPEG frames]
  F1 & F2 & F3 --> S[segment .mkv] --> J[join + audio mix → mp4]
```

Footage frames are picked identically on every path (frame grid, decoded from a quarter frame early, `fps` filter)
and converted from the source's colour matrix to BT.709, so segments of different kinds join without a visible seam.

## Encoder

`server/render/encoders.ts`: H.264 segments use x264 `veryfast` (`faster` for *high* and *small*), or a hardware
encoder when a one-off probe encode succeeds — VideoToolbox on macOS, NVENC elsewhere. A hardware encoder that fails
mid-export hands over to x264; mixed segments are re-encoded at the join.

## Knobs

| env | effect |
|---|---|
| `STUDIO_ENCODER=auto\|x264\|videotoolbox\|nvenc` | pick the H.264 encoder (default `auto`) |
| `STUDIO_X264_PRESET=…` | override the x264 preset |
| `STUDIO_EXPORT_FASTPATH=0` | every frame through the page (the old behaviour; for comparisons) |
| `STUDIO_EXPORT_PROFILE=1` | log per-frame seek / capture / encoder-wait times and why a clip offered no footage hole |

Settings → *Export speed (parallel renders)* is the number of renderer pages. The default is
`min(6, cores − 1, (RAM GB − 2) / 2)`; an export also holds extra pages back while free memory (or a container's
cgroup limit) is below 1.2 GB.

## Measuring

```sh
npm run build:web
node scripts/export-stress.mjs --minutes 3 --chapters 3 --workers 2                 # footage inside chapter clips
node scripts/export-stress.mjs --minutes 3 --chapters 3 --workers 2 --layout track  # footage on the video track
#   --overlay sparse|full|none, --kill-browser 12, --restart-at 20, --shards 4, --json out.json
```

It checks every output frame against the exact source frame and reports wall time, fps, peak RAM / threads and
CPU-seconds by process kind, and SSIM of the footage against the source.

## Cloud export on Modal (optional)

`cloud/modal_export.py` renders shards of an export on many [Modal](https://modal.com) containers and lets the local
editor join them and mix the audio (`videoOnly` / `videoParts` export options). Nothing in the editor calls it.

```sh
pip install modal && modal token new          # credentials stay in ~/.modal.toml
modal run cloud/modal_export.py --project ~/Smashcut/my-film --shard-seconds 60
```

Media are uploaded once (stored by name, size and mtime); later exports of the project upload only the small project
files. The cost is roughly `frames × CPU-seconds per frame × $/core-second` plus container start-up — well under a
dollar per hour of 1080p30 at Modal's published CPU rates. What usually decides whether the cloud is faster is the
uplink: an hour of camera footage is several GB to upload the first time.
