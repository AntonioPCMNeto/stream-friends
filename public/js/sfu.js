// LiveKit (SFU) transport for screen and webcam video. Presence — who is in the
// room, who is sharing, usernames — stays on the Socket.io layer (peers.js), and
// a client's LiveKit identity is its socket id, so a tile key
// (`${socketId}:${purpose}`) means the same thing in both transports.
//
// The server only hands out a join token when LiveKit is configured (see
// 'livekit-token' in server.js). Without one — or if connecting fails — the
// join resolves to 'mesh' and peers.js keeps doing peer-to-peer as before.
import { state } from './state.js';
import { renderTiles } from './tiles.js';
import { showToast } from './toast.js';
import { reportSfuFailure } from './sfuDiagnostic.js';
import { getIdentity } from './auth.js';

const LIVEKIT_MODULE = '../vendor/livekit-client.esm.mjs';
const TOKEN_TIMEOUT_MS = 3000;
// "Auto" means no cap in the mesh; LiveKit wants a number, so on the SFU it is
// sized to what is being captured: 4 Mbps at 720p30, growing with the square
// root of pixels-per-second (1080p30 ≈ 6, 1080p60 ≈ 8.5, capped at the
// selector's top preset). A flat number was too generous for small captures and
// too tight for big ones, and either way overshoots what a home uplink carries
// once several viewers are subscribed.
const AUTO_BASE_KBPS = 4000;
const AUTO_BASE_PIXELS_PER_SEC = 1280 * 720 * 30;
const AUTO_MIN_KBPS = 1500;
const AUTO_MAX_KBPS = 10000;
const AUTO_FALLBACK_KBPS = 8000; // capture size unknown

export function autoBitrateKbps(purpose) {
  const stream = purpose === 'webcam' ? state.webcamStream : state.screenStream;
  // A native share's size is what the helper reports; the placeholder track has none.
  const { width, height } = purpose === 'screen' && state.nativeScreen
    ? state.nativeSize || {}
    : stream?.getVideoTracks()[0]?.getSettings() || {};
  const fps = hooks.encodingTarget(purpose).fps || 30;
  if (!width || !height) return AUTO_FALLBACK_KBPS;
  const kbps = AUTO_BASE_KBPS * Math.sqrt((width * height * fps) / AUTO_BASE_PIXELS_PER_SEC);
  return Math.min(AUTO_MAX_KBPS, Math.max(AUTO_MIN_KBPS, Math.round(kbps / 100) * 100));
}
// Firefox's only H.264 codec is OpenH264 (Baseline, no hardware path) — see
// the matching const in peers.js. Used below to keep Firefox off the
// High/Main profiles the SFU steers Chromium encoders toward (it can't
// decode them) and off a primary codec it has no hardware encoder for.
const IS_FIREFOX = /firefox/i.test(navigator.userAgent);

let socket = null;
let hooks = { encodingTarget: () => ({ kbps: null, fps: null }), onDecided: () => {}, onViewersChanged: () => {}, preferHardwareH264: () => {} };

let lk = null; // livekit-client module, imported the first time a join gets a token
let room = null;
let mode = 'mesh'; // 'pending' while a join is deciding, then 'sfu' | 'mesh'
let decision = Promise.resolve('mesh');
let generation = 0; // bumped on every (re)connect / disconnect so a stale attempt can't clobber a newer one

const published = { screen: null, webcam: null }; // purpose -> { video, audio } LocalTrackPublication
// `${peerId}:${purpose}` the viewer hid (or auto-paused): their video publication
// stays unsubscribed, including one that shows up later.
const unwatched = new Set();

export function initSfu(theSocket, options) {
  socket = theSocket;
  hooks = { ...hooks, ...options };
}

export function transportMode() {
  return mode;
}

// Resolves once the latest join has settled on 'sfu' or 'mesh'.
export async function transportDecided() {
  let d;
  do {
    d = decision;
    await d;
  } while (d !== decision);
  return mode;
}

function requestToken() {
  return new Promise((resolve) => {
    // An older server never acks this event, so the timeout is what keeps a
    // join from waiting forever.
    socket.timeout(TOKEN_TIMEOUT_MS).emit('livekit-token', (err, reply) => resolve(err ? null : reply));
  });
}

// The desktop app's native capture helper joins as '<socketId>~screen' (see
// 'livekit-native-token' in server.js). To everything else it is the same person,
// so tile keys, hides and watches all go through the sharer's own id.
const NATIVE_SUFFIX = '~screen';
const peerOf = (identity) => (identity.endsWith(NATIVE_SUFFIX) ? identity.slice(0, -NATIVE_SUFFIX.length) : identity);
const participantsOf = (r, peerId) =>
  [r?.remoteParticipants.get(peerId), r?.remoteParticipants.get(peerId + NATIVE_SUFFIX)].filter(Boolean);
// Our own helper shows up in our own room too; we never want its video back.
const isOwnHelper = (r, participant) => participant.identity === `${r.localParticipant?.identity}${NATIVE_SUFFIX}`;

// Token + URL for the native capture helper's own connection, or null when the
// SFU isn't what this share would use (mesh, or a server without the event).
export function requestNativeToken() {
  if (mode !== 'sfu') return Promise.resolve(null);
  return new Promise((resolve) => {
    socket.timeout(TOKEN_TIMEOUT_MS).emit('livekit-native-token', (err, reply) => resolve(!err && reply?.enabled ? reply : null));
  });
}

function purposeOfSource(source) {
  const { Source } = lk.Track;
  if (source === Source.ScreenShare || source === Source.ScreenShareAudio) return 'screen';
  if (source === Source.Camera || source === Source.Microphone) return 'webcam';
  return null;
}

// A screen share is only watched, so a little delay is worth fewer hitches: the
// browser holds at least this much before playing, which absorbs packets that
// arrive unevenly. Video and its audio get the same so they stay together.
const SCREEN_JITTER_TARGET_MS = 100;

export function smoothScreenPlayout(receiver) {
  if (receiver && 'jitterBufferTarget' in receiver) receiver.jitterBufferTarget = SCREEN_JITTER_TARGET_MS;
}

function wireRoom(r, onDisconnected) {
  const { RoomEvent, Track } = lk;

  // A subscribed track becomes part of the same per-(peer, purpose) MediaStream
  // that tiles.js already renders from state.streams. Re-subscribing after a
  // hide hands us a fresh track, so any older one of the same kind goes first.
  r.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (isOwnHelper(r, participant)) {
      publication.setSubscribed(false);
      return;
    }
    const purpose = purposeOfSource(publication.source);
    if (!purpose) return;
    if (purpose === 'screen') smoothScreenPlayout(track.receiver);
    const key = `${peerOf(participant.identity)}:${purpose}`;
    let stream = state.streams.get(key);
    if (!stream) {
      stream = new MediaStream();
      state.streams.set(key, stream);
    }
    stream.getTracks()
      .filter((t) => t.kind === track.mediaStreamTrack.kind)
      .forEach((t) => stream.removeTrack(t));
    stream.addTrack(track.mediaStreamTrack);
    renderTiles();
  });

  // Unsubscribing is also what a hide looks like, so the stream (and its tile,
  // with the "hidden" cover) stays; only the track goes.
  r.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
    const purpose = purposeOfSource(publication.source);
    if (purpose) state.streams.get(`${peerOf(participant.identity)}:${purpose}`)?.removeTrack(track.mediaStreamTrack);
  });

  r.on(RoomEvent.TrackPublished, (publication, participant) => {
    if (isOwnHelper(r, participant)) {
      publication.setSubscribed(false);
      return;
    }
    const purpose = purposeOfSource(publication.source);
    if (purpose && publication.kind === Track.Kind.Video && unwatched.has(`${peerOf(participant.identity)}:${purpose}`)) {
      publication.setSubscribed(false);
    }
  });

  // The sharer stopped (or dropped that part of the share). The socket's
  // 'peer-share-status' normally beats this to it; this covers a publisher that
  // vanished without saying so.
  r.on(RoomEvent.TrackUnpublished, (publication, participant) => {
    const purpose = purposeOfSource(publication.source);
    if (!purpose) return;
    const peerId = peerOf(participant.identity);
    const stillPublishing = participantsOf(r, peerId).some((who) => [...who.trackPublications.values()].some(
      (p) => p.trackSid !== publication.trackSid && purposeOfSource(p.source) === purpose
    ));
    if (stillPublishing) return;
    state.streams.delete(`${peerId}:${purpose}`);
    renderTiles();
  });

  // Someone joined, left or just subscribed to one of our tracks: dynacast flips
  // the encoder on a moment later, and the sharer's idle-capture throttle has to
  // follow that right away or the new viewer's first keyframe waits on a 1 fps
  // capture (a black tile until the next stats tick, or until the picture moves).
  [RoomEvent.LocalTrackSubscribed, RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected]
    .forEach((event) => r.on(event, () => hooks.onViewersChanged()));

  // The server's 'peer-left' normally clears these first; this covers a track
  // that was still being subscribed when the participant went away.
  r.on(RoomEvent.ParticipantDisconnected, (participant) => {
    let removed = false;
    ['screen', 'webcam'].forEach((purpose) => {
      removed = state.streams.delete(`${peerOf(participant.identity)}:${purpose}`) || removed;
    });
    if (removed) renderTiles();
  });

  r.on(RoomEvent.Disconnected, () => onDisconnected(r));
}

function onMainRoomDisconnected(r) {
  if (r !== room) return; // we disconnected it ourselves
  console.error('[sfu] connection to the video server was lost');
  showToast('Conexão com o servidor de vídeo perdida. Reconectando…', 'error');
  beginTransport();
}

function signalUrls(directUrl) {
  if (!/^https?:$/.test(location.protocol)) return [directUrl]; // the desktop app (file://) has no same origin
  return [`${location.origin.replace(/^http/, 'ws')}/sfu`, directUrl];
}

function createRoom() {
  const r = new lk.Room({
    // Tiles are plain <video> elements fed from state.streams, not attach()ed
    // LiveKit elements, so adaptive streaming has nothing to measure.
    adaptiveStream: false,
    // Pauses the encoder while nobody is subscribed to our track.
    dynacast: true,
    stopLocalTrackOnUnpublish: false,
  });
  wireRoom(r, onMainRoomDisconnected);
  // Fires once the sender exists but before the offer is built, which is the
  // window to steer codec selection towards a hardware-encodable H.264.
  r.localParticipant.on(lk.ParticipantEvent.LocalSenderCreated, (sender, track) => {
    const publisher = r.engine.pcManager?.publisher;
    if (track.kind === lk.Track.Kind.Video && publisher) {
      hooks.preferHardwareH264({ getTransceivers: () => publisher.getTransceivers() }, sender);
    }
  });
  return r;
}

async function connect(mine) {
  const stale = () => mine !== generation;
  const settle = (next) => {
    if (!stale()) mode = next;
    return next;
  };

  let candidate = null;
  let sfuUrl = null;
  const failures = [];
  try {
    const reply = await requestToken();
    if (stale()) return mode;
    if (!reply?.enabled) return settle('mesh');
    sfuUrl = reply.url;

    lk = lk || await import(LIVEKIT_MODULE);
    if (stale()) return mode;

    // The same-origin proxy first (see /sfu in server.js), then the SFU's own
    // address: a network or content blocker that flags the SFU hostname only
    // breaks the second, and an older server without the proxy fails the first
    // with a 404 straight away.
    for (const url of signalUrls(reply.url)) {
      const attempt = createRoom();
      try {
        await attempt.connect(url, reply.token);
        candidate = attempt;
        break;
      } catch (err) {
        attempt.disconnect();
        failures.push({ via: url === reply.url ? 'direct' : 'proxy', error: err });
        if (stale()) return mode;
      }
    }
    if (!candidate) throw failures[failures.length - 1].error;
    if (stale()) {
      candidate.disconnect();
      return mode;
    }
    room = candidate;
    applyPendingHides();
    return settle('sfu');
  } catch (err) {
    console.error('[sfu] falling back to the peer-to-peer mesh:', err);
    candidate?.disconnect();
    if (!stale()) reportSfuFailure(failures.length ? failures : [{ via: 'setup', error: err }], socket, sfuUrl);
    return settle('mesh');
  }
}

// Called on every join (including a reconnect after a dropped socket): asks the
// server whether LiveKit is on, connects if so, and reports the outcome to
// onDecided so peers.js can (re)publish or fall back to offering mesh streams.
export function beginTransport() {
  disconnectSfu();
  mode = 'pending';
  const mine = ++generation;
  decision = connect(mine);
  decision.then((result) => {
    if (mine === generation) hooks.onDecided(result);
  });
  return decision;
}

export function disconnectSfu() {
  stopAllRemoteWatches();
  generation++;
  const r = room;
  room = null;
  published.screen = null;
  published.webcam = null;
  unwatched.clear();
  mode = 'mesh';
  r?.disconnect();
}

function videoPublishOptions(purpose) {
  const isScreen = purpose === 'screen';
  const { kbps, fps } = hooks.encodingTarget(purpose);
  const encoding = { maxBitrate: (kbps || autoBitrateKbps(purpose)) * 1000, maxFramerate: fps || undefined, priority: 'high' };
  return {
    source: isScreen ? lk.Track.Source.ScreenShare : lk.Track.Source.Camera,
    // Hardware-encodable on every GPU vendor, same reasoning as preferHardwareH264
    // in peers.js — except Firefox, which has no hardware H.264 path at all
    // (OpenH264 is software-only), so it publishes VP8 instead of fighting it.
    videoCodec: IS_FIREFOX ? 'vp8' : 'h264',
    // The SFU forwards whatever the publisher encoded, unchanged, to every
    // subscriber — it does not transcode. A Chromium publisher gets steered
    // toward H.264 High/Main profile for hardware encoding (sfuH264Score in
    // peers.js), which Firefox's Baseline-only OpenH264 decoder can't decode
    // at all: without a backup codec that was a silent black tile for every
    // Firefox viewer. This gives the SFU a VP8 layer to hand them instead.
    // (Skipped when we're already publishing VP8 as the primary — nothing to
    // back it up with.)
    backupCodec: IS_FIREFOX ? false : { codec: 'vp8' },
    // One layer: the point of the SFU is one encode, and a viewer that can't
    // keep up should lower the resolution via 'maintain-framerate', not switch layers.
    simulcast: false,
    degradationPreference: 'maintain-framerate',
    ...(isScreen ? { screenShareEncoding: encoding } : { videoEncoding: encoding }),
  };
}

async function publishAudio(purpose, mediaTrack) {
  const source = purpose === 'screen' ? lk.Track.Source.ScreenShareAudio : lk.Track.Source.Microphone;
  const track = new lk.LocalAudioTrack(mediaTrack, undefined, true);
  return room.localParticipant.publishTrack(track, { source, dtx: purpose === 'webcam' });
}

// Publishes the current local stream for a purpose, once, for every viewer.
export async function publishStream(purpose) {
  const stream = purpose === 'webcam' ? state.webcamStream : state.screenStream;
  if (!room || !stream) return;
  await unpublishStream(purpose);

  const pubs = {};
  const [video] = stream.getVideoTracks();
  const [audio] = stream.getAudioTracks();
  // A native share's video comes from the capture helper, so only the audio
  // (and nothing for the placeholder video track) goes out from here.
  if (video && !(purpose === 'screen' && state.nativeScreen)) {
    const track = new lk.LocalVideoTrack(video, undefined, true);
    pubs.video = await room.localParticipant.publishTrack(track, videoPublishOptions(purpose));
  }
  if (audio) pubs.audio = await publishAudio(purpose, audio);
  published[purpose] = pubs;

  // Stopped while the publish was still in flight.
  const current = purpose === 'webcam' ? state.webcamStream : state.screenStream;
  if (current !== stream) await unpublishStream(purpose);
}

export async function unpublishStream(purpose) {
  const pubs = published[purpose];
  published[purpose] = null;
  if (!pubs || !room) return;
  await Promise.all(
    [pubs.video, pubs.audio]
      .filter((pub) => pub?.track)
      .map((pub) => room.localParticipant.unpublishTrack(pub.track, false).catch(() => {}))
  );
}

// Source switch: the new capture goes onto the existing publications, so
// viewers keep the same track and just see the picture change.
export async function replacePublishedStream(purpose, newStream) {
  const pubs = published[purpose];
  if (!room || !pubs) return;
  const [video] = newStream.getVideoTracks();
  const [audio] = newStream.getAudioTracks();

  if (video && pubs.video?.track && !(purpose === 'screen' && state.nativeScreen)) {
    await pubs.video.track.replaceTrack(video, { userProvidedTrack: true });
  }

  if (pubs.audio && audio) {
    await pubs.audio.track.replaceTrack(audio, { userProvidedTrack: true });
  } else if (pubs.audio) {
    await room.localParticipant.unpublishTrack(pubs.audio.track, false).catch(() => {});
    pubs.audio = null;
  } else if (audio) {
    pubs.audio = await publishAudio(purpose, audio);
  }
}

export function getPublishedVideoSender(purpose) {
  return published[purpose]?.video?.track?.sender || null;
}

// Whether anything is receiving our video. dynacast switches the sender's
// encoding off when nobody is subscribed (or every viewer hid it) — it fires no
// event for that, so this reads the encoding directly; peers.js re-checks it on
// its stats tick, which is what lets the idle capture throttle follow.
export function hasSfuViewers(purpose) {
  const encoding = getPublishedVideoSender(purpose)?.getParameters().encodings?.[0];
  return encoding ? encoding.active !== false : true;
}

export function sfuViewerCount() {
  if (!room) return 0;
  return [...room.remoteParticipants.values()].filter((p) => !isOwnHelper(room, p)).length;
}

// The viewer's per-tile hide / the window-hidden auto-pause. Unsubscribing the
// video publication is what makes the server stop forwarding it, which is the
// same saving the mesh got by replaceTrack(null). Audio is left alone.
export function setSfuWatching(peerId, purpose, watching) {
  const key = `${peerId}:${purpose}`;
  if (watching) unwatched.delete(key); else unwatched.add(key);
  applySubscription(peerId, purpose, watching);
}

function applySubscription(peerId, purpose, watching) {
  [room, ...[...watchRooms.values()].map((entry) => entry.room)].forEach((r) => {
    participantsOf(r, peerId).forEach((who) => who.trackPublications.forEach((pub) => {
      if (pub.kind === lk.Track.Kind.Video && purposeOfSource(pub.source) === purpose) pub.setSubscribed(watching);
    }));
  });
}

// ---- Watching a stream from another channel ----
// A second, view-only connection to the sharer's channel (the stream stays
// published there; our own room is untouched). One LiveKit room per channel,
// shared by every stream we watch in it, and torn down with the last one.
// SFU only: a sharer on the mesh fallback publishes nothing there, which the
// timeout below reports.
const MAX_REMOTE_WATCHES = 2;
const WATCH_TIMEOUT_MS = 10000;
const watchRooms = new Map(); // channelId -> { room, keys:Set<tile key>, ready:Promise }

async function requestWatchToken(channelId) {
  const identity = await getIdentity().catch(() => null);
  return new Promise((resolve) => {
    socket.timeout(TOKEN_TIMEOUT_MS).emit(
      'livekit-watch-token',
      { channelId, accessToken: identity?.accessToken },
      (err, reply) => resolve(err ? null : reply)
    );
  });
}

// autoSubscribe is off for these rooms: the channel may have several sharers
// and we only want the ones we asked for.
function subscribeIfWanted(entry, publication, participant) {
  const purpose = purposeOfSource(publication.source);
  const key = `${peerOf(participant.identity)}:${purpose}`;
  if (purpose !== 'screen' || !entry.keys.has(key)) return;
  if (publication.kind === lk.Track.Kind.Video && unwatched.has(key)) return;
  publication.setSubscribed(true);
}

function openWatchRoom(channelId) {
  const entry = { room: null, keys: new Set(), ready: null };
  entry.ready = (async () => {
    const reply = await requestWatchToken(channelId);
    if (!reply?.enabled) throw new Error(reply?.denied ? 'denied' : 'unavailable');
    lk = lk || await import(LIVEKIT_MODULE);
    const { RoomEvent, Track } = lk;
    const makeRoom = () => {
      const r = new lk.Room({ adaptiveStream: false });
      wireRoom(r, (closed) => {
        if (watchRooms.get(channelId)?.room !== closed) return; // we closed it ourselves
        showToast('Conexão com a transmissão perdida.', 'error');
        [...entry.keys].forEach(stopRemoteWatch);
      });
      r.on(RoomEvent.TrackPublished, (pub, participant) => subscribeIfWanted(entry, pub, participant));
      // The sharer stopping (or leaving) ends the watch, tile and connection.
      r.on(RoomEvent.TrackUnpublished, (pub, participant) => {
        if (pub.kind === Track.Kind.Video && purposeOfSource(pub.source) === 'screen') stopRemoteWatch(`${peerOf(participant.identity)}:screen`);
      });
      r.on(RoomEvent.ParticipantDisconnected, (participant) => stopRemoteWatch(`${peerOf(participant.identity)}:screen`));
      return r;
    };
    // Same proxy-first order as the main connection (see signalUrls).
    let connected = null;
    for (const url of signalUrls(reply.url)) {
      const attempt = makeRoom();
      try {
        await attempt.connect(url, reply.token, { autoSubscribe: false });
        connected = attempt;
        break;
      } catch {
        attempt.disconnect();
      }
    }
    if (!connected) throw new Error('unavailable');
    entry.room = connected;
    return connected;
  })();
  entry.ready.catch(() => { if (watchRooms.get(channelId) === entry) watchRooms.delete(channelId); });
  watchRooms.set(channelId, entry);
  return entry;
}

export async function startRemoteWatch(channelId, channelName, sharerId, username) {
  const key = `${sharerId}:screen`;
  if (state.remoteWatch.has(key)) return;
  if (state.remoteWatch.size >= MAX_REMOTE_WATCHES) {
    showToast(`Você já está assistindo ${MAX_REMOTE_WATCHES} transmissões de outros canais.`, 'error');
    return;
  }
  state.remoteWatch.set(key, { channelId, channelName, username });
  const entry = watchRooms.get(channelId) || openWatchRoom(channelId);
  entry.keys.add(key);

  try {
    await entry.ready;
  } catch (err) {
    stopRemoteWatch(key);
    showToast(err.message === 'denied'
      ? 'Você não tem acesso a esse canal.'
      : 'Não foi possível abrir a transmissão (servidor de vídeo indisponível).', 'error');
    return;
  }
  if (!entry.keys.has(key)) return; // stopped while connecting
  participantsOf(entry.room, sharerId).forEach((sharer) => {
    sharer.trackPublications.forEach((pub) => subscribeIfWanted(entry, pub, sharer));
  });

  setTimeout(() => {
    if (!state.remoteWatch.has(key) || state.streams.has(key)) return;
    stopRemoteWatch(key);
    showToast('Transmissão indisponível fora do canal. Entre no canal para assistir.', 'error');
  }, WATCH_TIMEOUT_MS);
}

export function stopRemoteWatch(key) {
  const info = state.remoteWatch.get(key);
  if (!info) return;
  state.remoteWatch.delete(key);
  unwatched.delete(key);
  const entry = watchRooms.get(info.channelId);
  if (entry) {
    entry.keys.delete(key);
    if (!entry.keys.size) {
      watchRooms.delete(info.channelId);
      entry.ready.then((r) => r.disconnect(), () => {});
    }
  }
  state.streams.delete(key);
  renderTiles();
}

function stopAllRemoteWatches() {
  [...state.remoteWatch.keys()].forEach(stopRemoteWatch);
}

// Hides asked for while the join was still connecting apply to publications
// that were already there when we arrived.
function applyPendingHides() {
  unwatched.forEach((key) => {
    const split = key.lastIndexOf(':');
    applySubscription(key.slice(0, split), key.slice(split + 1), false);
  });
}

// RTCStatsReports for the stats badge and diagnostics: our outbound video per
// purpose, and each remote video we're receiving keyed like a tile.
export async function collectSfuStats() {
  const result = { outbound: {}, inbound: new Map() };
  if (!room) return result;

  const tasks = [];
  ['screen', 'webcam'].forEach((purpose) => {
    const track = published[purpose]?.video?.track;
    if (track) {
      tasks.push(track.getRTCStatsReport().then((report) => { if (report) result.outbound[purpose] = report; }).catch(() => {}));
    }
  });
  room.remoteParticipants.forEach((participant) => {
    participant.trackPublications.forEach((pub) => {
      const purpose = purposeOfSource(pub.source);
      const receiver = pub.track?.receiver;
      if (!purpose || pub.kind !== lk.Track.Kind.Video || !receiver) return;
      tasks.push(receiver.getStats().then((report) => result.inbound.set(`${peerOf(participant.identity)}:${purpose}`, report)).catch(() => {}));
    });
  });
  await Promise.all(tasks);
  return result;
}
