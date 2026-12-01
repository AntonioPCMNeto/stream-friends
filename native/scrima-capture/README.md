# scrima-capture

Native Windows screen-capture helper for the desktop app. Chromium's `getDisplayMedia` copies every
frame off the GPU before encoding, which costs most of the frames on AMD cards next to a game. This
captures with Windows Graphics Capture, converts BGRA -> NV12 and encodes H.264 on the GPU
(hardware Media Foundation encoder), and publishes the result straight to the LiveKit SFU as a
pre-encoded track.

- `publish --url wss://... --token ... [--fps 60 --kbps 8000 --height 1080] [--hwnd N | --point x,y]`
  is what `main.js` runs. One JSON object per line on stdout (`connected`, `started`, `stats`,
  `source-closed`, `disconnected`, `error`, `stopped`); stdin takes `kbps N` (the share's limit; the
  encoder follows the server's bandwidth estimate below it) or `stop` (closing stdin also stops it).
  Once a second `stats` also carries the frame gap (`gap_p99_ms`, `gap_max_ms`; a screen that doesn't
  change has long gaps) and the uplink (`loss_pct`, `rtt_ms`, `nack`, `pli`, `send_delay_ms`,
  `available_kbps`), the current `width`/`height` and `qp_floor`. `main.js` appends everything to
  `native-helper.log` in the app's userData folder.

While publishing, the output size steps down (1440p -> 1080p -> 720p, never below 720p; `resolution`
event) when the rate stays under what the size needs (4500 kbps at 1080p60, scaled by pixel rate) for
3 s *and* the picture is using it, and back up after 10 s at 1.3x that rate, or after 20 s of a calm
picture. Nothing changes in the 10 s after the start or after a change. `started` reports the full size.
- `bench [--seconds N --fps 60 --kbps 8000 --height H --window TITLE | --hwnd N | --point x,y --out f.h264]`
  captures and encodes without publishing and prints a per-second table. Use it while a game is
  running to see what the machine can actually deliver.

Build: `npm run build:native` (needs Rust and the MSVC C++ build tools). The static CRT in
The repo-root `.cargo/config.toml` (cargo reads it from the working directory upward, so it must not live inside the crate) is required because LiveKit's prebuilt libwebrtc is built with `/MT`. The
installer picks the exe up from `target/release` (see `extraResources` in package.json).

AMD quirks handled in `pipeline.rs`, applied to AMD encoders only: it sizes frames as if the stream
ran at 30 fps, so above 30 fps the bitrate parameter is scaled by 30/fps; low-latency mode is off
because it halves the frame rate; and in busy scenes it sends far more than asked while ignoring the
rate-control mode, peak and buffer settings, so a floor on the quantizer (`Governor`, which it does
obey) rises while the output runs ahead of the rate. A coarse picture left on a still screen is
encoded again every 100 ms until it is sharp. NVIDIA and Intel get the requested bitrate with low-latency mode on
(not yet tested on that hardware: run `bench` there and compare `kbps` and fps with what was asked).

Tests: `cargo test --release --manifest-path native/scrima-capture/Cargo.toml` from the repo root.
