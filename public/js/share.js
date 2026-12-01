import { state } from './state.js';
import { renderTiles } from './tiles.js';
import { startOutgoing, updateEncodingParams, announceSharingStatus, removeOutgoingTracks, replaceOutgoingStream, refreshCaptureThrottle } from './peers.js';
import { showToast } from './toast.js';
import { refreshParticipants } from './participants.js';
import { pickSource } from './screenPicker.js';
import { startAppAudio, stopAppAudio } from './appAudio.js';
import { startNativeVideo, stopNativeVideo } from './nativeShare.js';

const startBtn = document.getElementById('startShareBtn');
const switchBtn = document.getElementById('switchSourceBtn');
const shareControl = document.querySelector('.share-control');
const sharePanel = document.getElementById('sharePanel');
const confirmShareBtn = document.getElementById('confirmShareBtn');
const resolutionGroup = document.getElementById('resolutionGroup');
const framerateGroup = document.getElementById('framerateGroup');
const bitrateGroup = document.getElementById('bitrateGroup');
const webcamBtn = document.getElementById('startWebcamBtn');
const switchCameraBtn = document.getElementById('switchCameraBtn');

// Webcam has no quality panel — a facecam doesn't need screen-share-grade
// resolution controls, so it always captures at this fixed target.
// peers.js applies the matching fixed bitrate/framerate to the sender.
// `facingMode` is `ideal` (not `exact`) so it's a no-op on a single-camera
// desktop and a front/back selector on a phone.
const WEBCAM_VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

function webcamVideoConstraints(facingMode) {
  return { ...WEBCAM_VIDEO, facingMode: { ideal: facingMode } };
}

// Guards startSharing/switchSource/startWebcam against a rapid double-click
// firing a second concurrent getDisplayMedia/getUserMedia call before the
// first has resolved — the native permission prompt doesn't block a second
// JS call, so without this a double-click could orphan a MediaStream that
// never gets stopped. Screen actions share one flag since starting and
// switching can't overlap either.
let screenCaptureInFlight = false;
let webcamCaptureInFlight = false;
// Bumped by stopSharing/stopWebcam (leaving the room calls both): a capture that
// resolves after that is released instead of going live.
let screenSession = 0;
let webcamSession = 0;

// Wires a row of segmented buttons: clicking one marks it active and
// updates the group's data-value, which the Start button reads later.
// Exported for reuse by lobby.js's create-channel type picker.
export function initSegmented(group) {
  group.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      group.querySelectorAll('button').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      group.dataset.value = btn.dataset.value;
    });
  });
}

function setScreenShareUI(sharing) {
  startBtn.textContent = sharing ? '⏹ Parar Compartilhamento' : '🖥️ Iniciar Compartilhamento';
  startBtn.classList.toggle('btn-danger', sharing);
  startBtn.classList.toggle('btn-primary', !sharing);
  switchBtn.classList.toggle('hidden', !sharing);
}

const webcamIdleHtml = webcamBtn.innerHTML;

function setWebcamUI(sharing) {
  if (sharing) webcamBtn.textContent = '⏹';
  else webcamBtn.innerHTML = webcamIdleHtml;
  webcamBtn.title = sharing ? 'Parar Webcam' : 'Compartilhar Webcam';
  webcamBtn.setAttribute('aria-label', webcamBtn.title);
  webcamBtn.classList.toggle('btn-danger', sharing);
  webcamBtn.classList.toggle('btn-ghost', !sharing);
  if (!sharing) switchCameraBtn.classList.add('hidden');
}

// The "trocar câmera" button is only useful when there's more than one camera
// to switch between — enumerate after the webcam is live (labels/kinds are
// only reliable once capture permission has been granted) and show it then.
async function refreshSwitchCameraButton() {
  if (!state.isSharingWebcam) return switchCameraBtn.classList.add('hidden');
  let count = 0;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    count = devices.filter((d) => d.kind === 'videoinput').length;
  } catch { /* enumerateDevices unavailable — leave the button hidden */ }
  switchCameraBtn.classList.toggle('hidden', count < 2);
}

function openPanel() { sharePanel.classList.remove('hidden'); }
function closePanel() { sharePanel.classList.add('hidden'); }

// Stops our outgoing screen share. Stopping the local tracks alone doesn't
// tell any peer connection anything — announceSharingStatus(false) is what
// actually makes everyone's tile disappear immediately (peers.js acts on it
// directly), while removeOutgoingTracks() cleans up the WebRTC side
// (removes our senders and renegotiates) so restarting a share later
// doesn't pile a new track on top of a stale one.
// Safe to call even when not currently sharing (e.g. on room exit).
export function stopSharing() {
  screenSession++;
  const wasSharing = !!state.screenStream;
  if (state.screenStream) {
    state.screenStream.getTracks().forEach((track) => track.stop());
  }
  state.isSharingScreen = false;
  state.screenStream = null;
  stopNativeVideo();
  stopAppAudio();
  renderTiles();
  setScreenShareUI(false);
  if (wasSharing) {
    removeOutgoingTracks('screen');
    showToast('Compartilhamento de tela interrompido.');
    announceSharingStatus('screen', false);
    refreshParticipants();
  }
}

// Same as stopSharing() but for the webcam stream. Safe to call even when
// not currently sharing (e.g. on room exit).
export function stopWebcam() {
  webcamSession++;
  const wasSharing = !!state.webcamStream;
  if (state.webcamStream) {
    state.webcamStream.getTracks().forEach((track) => track.stop());
  }
  state.isSharingWebcam = false;
  state.webcamStream = null;
  renderTiles();
  setWebcamUI(false);
  if (wasSharing) {
    removeOutgoingTracks('webcam');
    showToast('Webcam desligada.');
    announceSharingStatus('webcam', false);
    refreshParticipants();
  }
}

// Runs the source picker + getDisplayMedia with the panel's current
// resolution/framerate. Returns the MediaStream ready to send (contentHint
// set, native-stop wired), or null if the user cancelled the picker. Throws
// on a real capture failure.
async function captureDisplay() {
  const framerate = Number(framerateGroup.dataset.value);
  // `ideal` only. A hard `max` makes the OS screen-capturer do its own
  // frame-rate limiting, which delivers frames unevenly; the encoder's
  // maxFramerate (peers.js) is a smoother ceiling. `min`/`exact` throw and
  // abort the capture, and a floor is meaningless anyway — screen capture
  // is content-driven, so a static screen legitimately produces fewer
  // frames than requested and no constraint can conjure the missing ones.
  const videoConstraints = { frameRate: { ideal: framerate } };

  if (resolutionGroup.dataset.value === 'auto') {
    // "Origem": capture at the streamer's real display resolution.
    // Unconstrained, Chrome/Electron usually hand back a downscaled buffer
    // (often 1920×1080). Requesting the physical pixel size as `ideal` gets
    // the native panel resolution for a full-screen share without forcing
    // an upscale of a smaller source (a single window or tab).
    videoConstraints.width = { ideal: Math.round(screen.width * devicePixelRatio) };
    videoConstraints.height = { ideal: Math.round(screen.height * devicePixelRatio) };
  } else {
    const [width, height] = resolutionGroup.dataset.value.split('x').map(Number);
    videoConstraints.width = { ideal: width };
    videoConstraints.height = { ideal: height };
  }

  // echoCancellation/noiseSuppression/autoGainControl default to browser
  // mic-processing behavior, which can audibly mangle captured system/tab
  // audio (music, game sound). This is display audio, not a microphone.
  const audioProcessing = {
    systemAudio: 'include',
    // Keeps this page's own playback (i.e. the voice-chat peers) out of a
    // system-audio capture, so viewers don't hear the call in the stream.
    // Chrome 140+ / Electron 44.4+; older engines ignore unknown constraints.
    restrictOwnAudio: true,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };

  let audioConstraint;
  let pickedSourceId = null;
  let pick = null;
  if (window.screenPicker) {
    // Electron: run our themed picker first, then request loopback audio
    // only if the user picked it — the handler in main.js must grant it, or
    // asking for audio aborts getDisplayMedia with "Invalid capture
    // constraints".
    pick = await pickSource();
    if (!pick) return null; // user cancelled — no toast, matches native behavior
    pickedSourceId = pick.sourceId;
    await window.screenPicker.choose({ sourceId: pick.sourceId, withAudio: pick.audioMode === 'system' });
    audioConstraint = pick.audioMode === 'system' ? audioProcessing : false;
  } else {
    audioConstraint = audioProcessing;
  }

  // Desktop, on the SFU: the video comes from the native capture helper instead
  // (null means it can't be used right now, and the regular path below runs).
  if (window.screenPicker && pick) {
    const native = await captureNative(pick, framerate, audioConstraint);
    if (native) return native;
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: videoConstraints,
    audio: audioConstraint,
  });
  await useFilteredAppAudio(stream, audioConstraint, pickedSourceId);

  // Tells the encoder to favor smooth frame delivery over per-frame
  // sharpness — the default ('detail') optimizes for static content and
  // will drop frames under bandwidth pressure instead of losing quality.
  stream.getVideoTracks()[0].contentHint = 'motion';
  // User stopping capture from the browser's native share bar.
  stream.getVideoTracks()[0].onended = () => stopSharing();
  state.videoFramerateFps = framerate;
  return stream;
}

// Desktop: with Discord running, swap the system audio for a capture that
// leaves Discord's voice chat out (no choice to make — it's always off the
// stream). Without Discord, or if that capture can't start, the regular
// system audio stays.
async function useFilteredAppAudio(stream, audioConstraint, pickedSourceId) {
  if (!(window.screenPicker && audioConstraint)) return;
  const filtered = await startAppAudio(pickedSourceId);
  if (!filtered) return;
  stream.getAudioTracks().forEach((t) => { stream.removeTrack(t); t.stop(); });
  stream.addTrack(filtered.track);
  showToast(filtered.mode === 'include'
    ? 'Só o som do programa da janela vai para a transmissão.'
    : 'O som do Discord não vai para a transmissão.');
}

// The native-helper variant of a share: the helper captures, encodes and publishes
// the video; this page only supplies the audio and keeps a stream whose video
// track is a placeholder. Returns null (nothing started) when it can't be used.
async function captureNative(pick, framerate, audioConstraint) {
  const height = resolutionGroup.dataset.value === 'auto' ? 0 : Number(resolutionGroup.dataset.value.split('x')[1]) || 0;
  const audioTracks = [];
  const stream = await startNativeVideo({
    sourceId: pick.sourceId,
    fps: framerate,
    height,
    kbps: state.videoBitrateKbps || 8000,
    audioTracks,
    onLost: ({ event }) => {
      // Closing the shared window ends the share, as it does in a regular capture.
      if (event !== 'source-closed') showToast('A captura de tela nativa parou. Compartilhe a tela de novo.', 'error');
      stopSharing();
    },
  });
  if (!stream) return null;

  try {
    if (audioConstraint) {
      // Loopback audio only comes with a display capture request in Electron, so
      // ask for a tiny video next to it and drop that video right away.
      const audioOnly = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 1, width: { ideal: 320 }, height: { ideal: 180 } },
        audio: audioConstraint,
      });
      audioOnly.getVideoTracks().forEach((t) => t.stop());
      audioOnly.getAudioTracks().forEach((t) => { audioTracks.push(t); stream.addTrack(t); });
      await useFilteredAppAudio(stream, audioConstraint, pick.sourceId);
    }
  } catch (err) {
    stopNativeVideo();
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }

  stream.isNative = true;
  stream.getVideoTracks()[0].contentHint = 'motion';
  stream.getVideoTracks()[0].onended = () => stopSharing();
  state.videoFramerateFps = framerate;
  return stream;
}

window.addEventListener('native-share-lost', () => {
  if (!state.nativeScreen) return;
  showToast('A conexão com o servidor de vídeo mudou. Compartilhe a tela de novo.', 'error');
  stopSharing();
});

function discardScreenCapture(stream) {
  stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  stopNativeVideo();
  stopAppAudio();
}

function reportCaptureError(err, isWebcam = false) {
  console.error(`Failed to capture ${isWebcam ? 'webcam' : 'screen'}:`, err);
  // getDisplayMedia/getUserMedia don't distinguish "user clicked Cancel"
  // from "user denied permission" — both surface as NotAllowedError.
  if (err.name === 'NotAllowedError') {
    showToast('Permissão negada ou compartilhamento cancelado.', 'error');
  } else if (err.name === 'NotSupportedError' || err.name === 'NotFoundError') {
    showToast(
      isWebcam ? 'Nenhuma webcam encontrada ou não suportada.' : 'Compartilhamento de tela não é suportado neste navegador/dispositivo.',
      'error'
    );
  } else {
    showToast(`Erro ao capturar ${isWebcam ? 'a webcam' : 'a tela'}: ${err.name} — ${err.message}`, 'error');
  }
}

// HOST SIDE: capture screen and call everyone in the room
async function startSharing() {
  if (screenCaptureInFlight) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showToast('Compartilhamento de tela não é suportado neste navegador/dispositivo.', 'error');
    return;
  }

  screenCaptureInFlight = true;
  const session = screenSession;
  try {
    const stream = await captureDisplay();
    if (!stream) return; // picker cancelled
    if (session !== screenSession) return discardScreenCapture(stream);

    state.screenStream = stream;
    state.isSharingScreen = true;
    renderTiles();
    showToast('Você começou a compartilhar sua tela.');
    setScreenShareUI(true);
    announceSharingStatus('screen', true);
    refreshParticipants();

    await startOutgoing('screen');
  } catch (err) {
    reportCaptureError(err);
  } finally {
    screenCaptureInFlight = false;
  }
}

// HOST SIDE: turn the webcam on and call everyone in the room. Independent
// of screen sharing — either, both, or neither can be active.
async function startWebcam() {
  if (webcamCaptureInFlight) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Câmera não é suportada neste navegador/dispositivo.', 'error');
    return;
  }

  webcamCaptureInFlight = true;
  const session = webcamSession;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: webcamVideoConstraints(state.webcamFacing),
      audio: true,
    });
    if (session !== webcamSession) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    // Device unplugged / permission revoked mid-call.
    stream.getVideoTracks()[0].onended = () => stopWebcam();

    state.webcamStream = stream;
    state.isSharingWebcam = true;
    renderTiles();
    showToast('Webcam ligada.');
    setWebcamUI(true);
    announceSharingStatus('webcam', true);
    refreshParticipants();
    refreshSwitchCameraButton();

    await startOutgoing('webcam');
  } catch (err) {
    reportCaptureError(err, true);
  } finally {
    webcamCaptureInFlight = false;
  }
}

// HOST SIDE: pick a different screen/window and swap it in live — viewers
// keep watching, the picture just changes (see replaceOutgoingStream).
async function switchSource() {
  if (!state.isSharingScreen || screenCaptureInFlight) return;
  screenCaptureInFlight = true;
  const session = screenSession;
  const previous = state.screenStream;
  try {
    const wasNative = state.nativeScreen;
    const stream = await captureDisplay();
    if (!stream) return; // picker cancelled — current share untouched
    if (session !== screenSession) return discardScreenCapture(stream);

    if (Boolean(stream.isNative) !== wasNative) {
      // Going between a native and a regular capture changes who publishes the
      // video, so this is a fresh publish rather than a track swap.
      if (wasNative) stopNativeVideo();
      removeOutgoingTracks('screen');
      state.screenStream = stream;
      renderTiles();
      await startOutgoing('screen');
    } else {
      await replaceOutgoingStream('screen', stream);
      if (session !== screenSession) return discardScreenCapture(stream);
      state.screenStream = stream;
      renderTiles(); // repoints the local preview
      refreshCaptureThrottle();
    }

    previous.getVideoTracks().forEach((t) => { t.onended = null; });
    previous.getTracks().forEach((t) => t.stop());
    showToast('Fonte de compartilhamento trocada.');
  } catch (err) {
    // captureDisplay threw — the previous stream is still live and still
    // wired to every viewer, so there's nothing to roll back.
    reportCaptureError(err);
  } finally {
    screenCaptureInFlight = false;
  }
}

// HOST SIDE: flip between the front and back camera (or any two cameras) and
// swap it into the live webcam share — viewers keep watching, the picture
// just changes (replaceOutgoingStream). The existing audio track is carried
// over untouched so the mic isn't re-prompted or glitched. iOS can't hold two
// camera captures at once, so the old video track is stopped *before* the new
// one is acquired — a brief freeze, but it works everywhere. If acquiring the
// new camera then fails, the share can't recover (old track already stopped),
// so it's torn down cleanly rather than left with a dead track.
async function switchCamera() {
  if (!state.isSharingWebcam || webcamCaptureInFlight) return;
  webcamCaptureInFlight = true;

  const session = webcamSession;
  const previous = state.webcamStream;
  const audioTrack = previous.getAudioTracks()[0] || null;
  const nextFacing = state.webcamFacing === 'environment' ? 'user' : 'environment';
  let newVideo = null;

  try {
    previous.getVideoTracks().forEach((t) => { t.onended = null; t.stop(); });

    const captured = await navigator.mediaDevices.getUserMedia({
      video: webcamVideoConstraints(nextFacing),
      audio: false,
    });
    newVideo = captured.getVideoTracks()[0];
    newVideo.onended = () => stopWebcam();

    const newStream = new MediaStream();
    newStream.addTrack(newVideo);
    if (audioTrack) newStream.addTrack(audioTrack);

    if (session === webcamSession) await replaceOutgoingStream('webcam', newStream);
    if (session !== webcamSession) {
      newVideo.onended = null;
      newVideo.stop();
      return;
    }
    state.webcamStream = newStream;
    state.webcamFacing = nextFacing;
    renderTiles();
    refreshCaptureThrottle();
    showToast('Câmera trocada.');
  } catch (err) {
    console.error('Failed to switch camera:', err);
    showToast('Não foi possível trocar de câmera.', 'error');
    if (newVideo) newVideo.onended = null;
    newVideo?.stop();
    if (session === webcamSession) stopWebcam();
  } finally {
    webcamCaptureInFlight = false;
  }
}

export function initSharing() {
  initSegmented(resolutionGroup);
  initSegmented(framerateGroup);
  initSegmented(bitrateGroup);

  // Bitrate/framerate can change on the fly: push them to active senders
  // immediately instead of waiting for the next share to pick them up.
  // (Framerate here only caps the outgoing encode — it can't raise the
  // capture rate above what getDisplayMedia was started with.) Screen only
  // — webcam has no quality panel.
  bitrateGroup.addEventListener('click', (e) => {
    if (e.target.tagName !== 'BUTTON') return;
    state.videoBitrateKbps = Number(bitrateGroup.dataset.value) || null;
    if (state.isSharingScreen) updateEncodingParams('screen');
  });

  framerateGroup.addEventListener('click', (e) => {
    if (e.target.tagName !== 'BUTTON') return;
    state.videoFramerateFps = Number(framerateGroup.dataset.value) || null;
    if (state.isSharingScreen) updateEncodingParams('screen');
  });

  startBtn.addEventListener('click', () => {
    if (state.isSharingScreen) {
      stopSharing();
    } else if (sharePanel.classList.contains('hidden')) {
      openPanel();
    } else {
      closePanel();
    }
  });

  switchBtn.addEventListener('click', switchSource);

  webcamBtn.addEventListener('click', () => {
    if (state.isSharingWebcam) stopWebcam(); else startWebcam();
  });

  switchCameraBtn.addEventListener('click', switchCamera);

  confirmShareBtn.addEventListener('click', () => {
    closePanel();
    startSharing();
  });

  // Close the panel on an outside click or Escape, without swallowing the
  // click that opened it (startBtn's own listener runs first via bubbling).
  document.addEventListener('click', (e) => {
    if (!sharePanel.classList.contains('hidden') && !shareControl.contains(e.target)) {
      closePanel();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePanel();
  });
}
