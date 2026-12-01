import { state } from './state.js';
import { setWatching, refreshCaptureThrottle } from './peers.js';
import { stopRemoteWatch } from './sfu.js';

const videosContainer = document.getElementById('videos');
const tiles = new Map(); // tile key ('local' or socket id) -> tile <div>

// Fullscreens the tile wrapper, not the <video> itself — Chrome overlays
// its own native play/pause/volume controls when a <video> element goes
// fullscreen directly, which makes no sense for a live stream and hides
// our own overlay. Fullscreening the wrapping div avoids that.
function toggleFullscreen(el) {
  if (document.fullscreenElement === el) {
    document.exitFullscreen();
  } else {
    el.requestFullscreen();
  }
}

// Fades the overlay and nav arrows (and hides the cursor) once the pointer
// sits still for a couple of seconds, the way YouTube/Discord players do.
// Any movement brings them back; leaving the tile hides them immediately;
// holding the pointer down (dragging the volume slider) keeps them up.
function initAutoHide(tile) {
  let timer;
  let held = false;
  const arm = () => {
    clearTimeout(timer);
    if (held) return;
    timer = setTimeout(() => tile.classList.add('controls-hidden'), 2500);
  };
  const show = () => {
    tile.classList.remove('controls-hidden');
    arm();
  };
  tile.addEventListener('pointermove', show);
  tile.addEventListener('pointerdown', () => { held = true; show(); });
  tile.addEventListener('pointerup', () => { held = false; arm(); });
  tile.addEventListener('pointerleave', () => {
    if (held) return;
    clearTimeout(timer);
    tile.classList.add('controls-hidden');
  });
  show();
}

// Switches to the next/previous tile's fullscreen. Wraps around; a no-op with
// a single tile. Exits first, then re-enters: calling requestFullscreen() on a
// second element while one is already fullscreen *stacks* it rather than
// swapping, so a later exitFullscreen() pops back to the previous tile instead
// of returning to the grid.
async function switchFullscreen(direction) {
  const current = document.fullscreenElement;
  if (!current) return;

  const keys = [...tiles.keys()];
  const currentIndex = keys.findIndex((key) => tiles.get(key) === current);
  if (currentIndex === -1) return;

  const nextIndex = (currentIndex + direction + keys.length) % keys.length;
  const next = tiles.get(keys[nextIndex]);
  if (next === current) return;

  try {
    await document.exitFullscreen();
    await next.requestFullscreen();
  } catch (err) {
    // Transient activation may not survive the exit; dropping to the grid is
    // an acceptable fallback.
    console.error('Failed to switch fullscreen tile:', err);
  }
}

// `f` exits fullscreen too, alongside the browser's native Esc. Ignored while
// typing into an input so it doesn't eat the keystroke.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'f' && e.key !== 'F') return;
  if (!document.fullscreenElement) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  document.exitFullscreen();
});

// Tile key is `local:screen`, `local:webcam`, or `${peerId}:screen` /
// `${peerId}:webcam` — mirrors the connKey scheme in peers.js. Returns the
// purpose ('screen'/'webcam') and, for remote tiles, the peer id.
function purposeOfKey(key) {
  return key.slice(key.lastIndexOf(':') + 1);
}

// Builds one video tile (your own preview or a remote streamer's). Tiles
// always start muted — Chrome blocks unmuted autoplay without a prior user
// gesture, which a friend just opening the room link won't have given yet.
// Remote tiles get a mute toggle and a volume slider. The stream and label
// are filled in by renderTiles(); everything transient the viewer sets here
// (mute, volume, stats visibility, which controls show) lives on the node
// and survives every re-render.
function createTile(isLocal, key) {
  const tile = document.createElement('div');
  tile.className = 'tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.ondblclick = () => toggleFullscreen(tile);

  // "Hide this stream" cover — click it (or the 👁 button) to bring the
  // stream back. Built for remote tiles and for your own screen preview
  // (which starts hidden); wired further down.
  let hiddenCover = null;

  const statsEl = document.createElement('div');
  statsEl.className = 'tile-stats';

  const overlay = document.createElement('div');
  overlay.className = 'tile-overlay';

  const labelEl = document.createElement('span');
  labelEl.className = 'tile-label';

  const actions = document.createElement('div');
  actions.className = 'tile-actions';

  if (!isLocal) {
    const peerId = key.slice(0, key.lastIndexOf(':'));
    const purpose = purposeOfKey(key);

    const muteBtn = document.createElement('button');
    muteBtn.className = 'icon-btn';
    muteBtn.title = 'Mudo';
    muteBtn.setAttribute('aria-label', 'Mudo');
    muteBtn.textContent = '🔇';

    const applyMuted = (muted) => {
      video.muted = muted;
      const label = muted ? 'Ativar som' : 'Mudo';
      muteBtn.textContent = muted ? '🔇' : '🔊';
      muteBtn.title = label;
      muteBtn.setAttribute('aria-label', label);
    };
    muteBtn.onclick = () => applyMuted(!video.muted);

    // Tell the sharer to stop / resume sending us this screen. While hidden
    // they encode nothing for us — it's a real bandwidth + CPU cut on both
    // ends, not just a UI hide. Hiding also mutes the audio (which keeps
    // arriving) and un-hiding restores whatever mute state you had before.
    const watchBtn = document.createElement('button');
    watchBtn.className = 'icon-btn';
    watchBtn.title = 'Ocultar stream';
    watchBtn.setAttribute('aria-label', 'Ocultar stream');
    watchBtn.textContent = '👁';

    hiddenCover = document.createElement('button');
    hiddenCover.className = 'stream-hidden-cover';
    hiddenCover.textContent = 'Stream oculto — clique para mostrar';

    let mutedBeforeHide = true;
    const toggleHidden = () => {
      const hidden = tile.classList.toggle('stream-hidden');
      watchBtn.textContent = hidden ? '🚫' : '👁';
      watchBtn.title = hidden ? 'Mostrar stream' : 'Ocultar stream';
      watchBtn.setAttribute('aria-label', watchBtn.title);
      if (hidden) {
        mutedBeforeHide = video.muted;
        applyMuted(true);
      } else {
        applyMuted(mutedBeforeHide);
      }
      setWatching(peerId, purpose, !hidden);
    };
    watchBtn.onclick = toggleHidden;
    hiddenCover.onclick = toggleHidden;
    actions.appendChild(watchBtn);
    actions.appendChild(muteBtn);

    const volumeSlider = document.createElement('input');
    volumeSlider.type = 'range';
    volumeSlider.className = 'volume-slider';
    volumeSlider.min = '0';
    volumeSlider.max = '1';
    volumeSlider.step = '0.05';
    volumeSlider.value = '1';
    volumeSlider.title = 'Volume';
    volumeSlider.setAttribute('aria-label', 'Volume');
    volumeSlider.oninput = () => {
      video.volume = Number(volumeSlider.value);
      video.muted = false;
      muteBtn.textContent = '🔊';
      muteBtn.title = 'Mudo';
    };
    actions.appendChild(volumeSlider);

    // A stream from another channel has no room to leave: stopping the watch
    // is the whole way out (it also closes the connection to that channel).
    if (state.remoteWatch.has(key)) {
      const stopBtn = document.createElement('button');
      stopBtn.className = 'icon-btn';
      stopBtn.title = 'Parar de assistir';
      stopBtn.setAttribute('aria-label', 'Parar de assistir');
      stopBtn.textContent = '✕';
      stopBtn.onclick = () => stopRemoteWatch(key);
      actions.appendChild(stopBtn);
    }
  }

  // Your own screen preview is off by default: it's a full-rate decode +
  // composite of the very screen being captured, running for as long as the
  // window is alive — pure overhead next to a game, and you're already
  // looking at what's being shared. Turning it on is a click; the stream sent
  // to viewers is unaffected either way. (Webcam preview stays on — it's a
  // small facecam and the only way to check your framing.) renderTiles()
  // honors `previewOff` by leaving srcObject unset, which is what actually
  // stops the decode/paint work.
  if (isLocal && purposeOfKey(key) === 'screen') {
    tile.previewOff = true;
    tile.classList.add('stream-hidden');

    const previewBtn = document.createElement('button');
    previewBtn.className = 'icon-btn';
    actions.appendChild(previewBtn);

    hiddenCover = document.createElement('button');
    hiddenCover.className = 'stream-hidden-cover';
    hiddenCover.textContent = 'Prévia desligada para poupar CPU/GPU — clique para mostrar';

    const setPreview = (on) => {
      tile.previewOff = !on;
      tile.classList.toggle('stream-hidden', !on);
      video.srcObject = on ? tile.liveStream : null;
      previewBtn.textContent = on ? '👁' : '🚫';
      previewBtn.title = on ? 'Ocultar prévia' : 'Mostrar prévia';
      previewBtn.setAttribute('aria-label', previewBtn.title);
      refreshCaptureThrottle();
    };
    setPreview(false);
    previewBtn.onclick = () => setPreview(tile.previewOff);
    hiddenCover.onclick = () => setPreview(true);
  }

  if (document.pictureInPictureEnabled && !video.disablePictureInPicture) {
    const pipBtn = document.createElement('button');
    pipBtn.className = 'icon-btn';
    pipBtn.title = 'Picture-in-Picture';
    pipBtn.setAttribute('aria-label', 'Picture-in-Picture');
    pipBtn.textContent = '🗗';
    pipBtn.onclick = async () => {
      try {
        if (document.pictureInPictureElement === video) {
          await document.exitPictureInPicture();
        } else {
          await video.requestPictureInPicture();
        }
      } catch (err) {
        console.error('Failed to toggle Picture-in-Picture:', err);
      }
    };
    actions.appendChild(pipBtn);
  }

  // Toggles the resolution/fps/bitrate badge. Off by default — it's
  // diagnostic detail, not something to stare at during a normal watch.
  const infoBtn = document.createElement('button');
  infoBtn.className = 'icon-btn';
  infoBtn.title = 'Informações do stream';
  infoBtn.setAttribute('aria-label', 'Informações do stream');
  infoBtn.setAttribute('aria-pressed', 'false');
  infoBtn.textContent = 'ℹ️';
  infoBtn.onclick = () => {
    const on = tile.classList.toggle('stats-visible');
    infoBtn.setAttribute('aria-pressed', String(on));
    if (on && !isLocal) collectFrameGaps(tile);
    refreshCaptureThrottle();
  };
  actions.appendChild(infoBtn);

  const fullscreenBtn = document.createElement('button');
  fullscreenBtn.className = 'icon-btn';
  fullscreenBtn.title = 'Tela cheia';
  fullscreenBtn.setAttribute('aria-label', 'Tela cheia');
  fullscreenBtn.textContent = '⛶';
  fullscreenBtn.onclick = () => toggleFullscreen(tile);
  actions.appendChild(fullscreenBtn);

  const prevBtn = document.createElement('button');
  prevBtn.className = 'tile-nav prev';
  prevBtn.title = 'Stream anterior';
  prevBtn.setAttribute('aria-label', 'Stream anterior');
  prevBtn.textContent = '◀';
  prevBtn.onclick = () => switchFullscreen(-1);

  const nextBtn = document.createElement('button');
  nextBtn.className = 'tile-nav next';
  nextBtn.title = 'Próximo stream';
  nextBtn.setAttribute('aria-label', 'Próximo stream');
  nextBtn.textContent = '▶';
  nextBtn.onclick = () => switchFullscreen(1);

  overlay.appendChild(labelEl);
  overlay.appendChild(actions);
  tile.appendChild(video);
  if (hiddenCover) tile.appendChild(hiddenCover); // above the video, below the controls
  tile.appendChild(statsEl);
  tile.appendChild(prevBtn);
  tile.appendChild(nextBtn);
  tile.appendChild(overlay);

  return tile;
}

const PURPOSE_LABEL = { screen: 'Tela', webcam: 'Webcam' };

// Reconciles the tile grid against current state: a local preview per active
// outgoing stream (state.screenStream / state.webcamStream — either, both,
// or neither may be live) plus one tile per inbound stream (state.streams,
// keyed `${peerId}:${purpose}`). Idempotent — call it after any change that
// adds or drops a stream. Existing tile nodes are reused, so playback / PiP
// / volume / the stats toggle are never interrupted by a re-render.
export function renderTiles() {
  const desired = new Map(); // key -> { stream, label, isLocal }

  if (state.screenStream) {
    desired.set('local:screen', {
      stream: state.screenStream,
      label: `Você (${state.myUsername}) — Tela`,
      isLocal: true,
    });
  }
  if (state.webcamStream) {
    desired.set('local:webcam', {
      stream: state.webcamStream,
      label: `Você (${state.myUsername}) — Webcam`,
      isLocal: true,
    });
  }
  for (const [key, stream] of state.streams) {
    const peerId = key.slice(0, key.lastIndexOf(':'));
    const purpose = purposeOfKey(key);
    // A stream can outlive its peer (late SFU track, in-flight signal after
    // peer-left) or beat the peer's announcement; show it only while the peer
    // is actually in the room — or we're deliberately watching it from another
    // channel (state.remoteWatch).
    const remote = state.remoteWatch.get(key);
    if (!remote && !state.knownPeers.has(peerId)) continue;
    const name = remote?.username || state.peerUsernames.get(peerId) || 'Alguém';
    desired.set(key, {
      stream,
      label: `${name} — ${PURPOSE_LABEL[purpose] || purpose}${remote ? ` · #${remote.channelName}` : ''}`,
      isLocal: false,
    });
  }

  for (const key of [...tiles.keys()]) {
    if (!desired.has(key)) {
      tiles.get(key).remove();
      tiles.delete(key);
    }
  }

  for (const [key, { stream, label, isLocal }] of desired) {
    let tile = tiles.get(key);
    if (!tile) {
      tile = createTile(isLocal, key);
      videosContainer.appendChild(tile);
      initAutoHide(tile);
      tiles.set(key, tile);
    }
    const video = tile.querySelector('video');
    tile.liveStream = stream;
    const shown = tile.previewOff ? null : stream;
    if (video.srcObject !== shown) video.srcObject = shown;
    const labelEl = tile.querySelector('.tile-label');
    if (labelEl.textContent !== label) labelEl.textContent = label;
  }
}

const MAX_GAP_SAMPLES = 600; // about 10 s at 60 fps
const GAP_PAUSE_MS = 2000; // longer than this is a hidden window or stream, not stutter

// Intervals between the frames a remote tile actually puts on screen, collected
// only while its badge is open.
function collectFrameGaps(tile) {
  const video = tile.querySelector('video');
  if (!video.requestVideoFrameCallback || tile.frameGaps) return;
  tile.frameGaps = [];
  let last = null;
  const onFrame = (_now, frame) => {
    if (!tile.classList.contains('stats-visible')) {
      tile.frameGaps = null;
      return;
    }
    // A busy page can skip callbacks, so the time is shared among the frames it covers.
    const frames = last ? frame.presentedFrames - last.presentedFrames : 0;
    if (frames > 0) {
      const gap = (frame.presentationTime - last.presentationTime) / frames;
      if (gap < GAP_PAUSE_MS) tile.frameGaps.push(gap);
      if (tile.frameGaps.length > MAX_GAP_SAMPLES) tile.frameGaps.shift();
    }
    last = frame;
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
}

// 99th percentile of those intervals in ms, or null before there is any.
export function frameGapP99(key) {
  const gaps = tiles.get(key)?.frameGaps;
  if (!gaps?.length) return null;
  const sorted = [...gaps].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.99) - 1];
}

// Whether the viewer has the ℹ️ badge open on this tile. peers.js uses it to
// skip stats work nobody is looking at.
export function isStatsVisible(key) {
  return Boolean(tiles.get(key)?.classList.contains('stats-visible'));
}

// Whether your own preview of a given purpose ('screen' / 'webcam') is
// currently turned on. peers.js keeps capturing at full rate only while
// something (a viewer, or this preview) actually consumes the frames.
export function isLocalPreviewOn(purpose) {
  const tile = tiles.get(`local:${purpose}`);
  return Boolean(tile) && !tile.previewOff;
}

// Whether the viewer used the per-tile hide toggle on a remote stream.
// peers.js won't auto-pause/resume a stream the viewer hid on purpose.
export function isManuallyHidden(key) {
  return Boolean(tiles.get(key)?.classList.contains('stream-hidden'));
}

// Updates the small "1280x720 · 30fps · 850kbps" badge shown on a tile.
// No-op if the tile doesn't exist (e.g. a stats sample arriving right as
// the tile is torn down).
export function updateTileStats(key, text) {
  const tile = tiles.get(key);
  if (!tile) return;
  tile.querySelector('.tile-stats').textContent = text;
}
