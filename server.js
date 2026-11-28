require('dotenv').config();

const express = require('express');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const server = http.createServer(app);

// Optional — only set once SUPABASE_URL/SUPABASE_ANON_KEY are configured
// (see .env.example). Absent them, join-room's accessToken verification is
// simply skipped and every join is treated as an unverified guest, same as
// before accounts existed.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const supabase = SUPABASE_URL && SUPABASE_ANON_KEY ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

// Frontend has no build step, so it can't read process.env — this hands it
// the two (public, safe-to-expose) values it needs to talk to Supabase
// directly. Served as JS rather than JSON so a plain <script src> can pull
// it in before main.js runs.
app.get('/config.js', (req, res) => {
  res.type('application/javascript').send(
    `window.SUPABASE_URL = ${JSON.stringify(SUPABASE_URL || '')};\n` +
    `window.SUPABASE_ANON_KEY = ${JSON.stringify(SUPABASE_ANON_KEY || '')};\n`
  );
});

// TURN credentials for WebRTC's NAT-traversal fallback (symmetric NATs,
// CGNAT, restrictive firewalls — anything direct P2P can't get through).
// Proxies Cloudflare Realtime TURN via Hugging Face's free relay
// (https://huggingface.co/blog/fastrtc-cloudflare): a free HF account +
// access token gets 10GB/mo of real TURN relay, no credit card. The HF
// token is the secret half of that — it stays server-side; only the
// short-lived Cloudflare credentials this returns reach the client.
// Without HF_TOKEN configured (see .env.example), every viewer falls back
// to STUN-only, same as before this existed — direct P2P still works,
// relayed connections don't.
const HF_TOKEN = process.env.HF_TOKEN;
const CLOUDFLARE_FASTRTC_TURN_URL = 'https://turn.fastrtc.org/credentials';
const STUN_ONLY_FALLBACK = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

app.get('/api/ice-servers', async (req, res) => {
  if (!HF_TOKEN) return res.json(STUN_ONLY_FALLBACK);
  try {
    const response = await fetch(`${CLOUDFLARE_FASTRTC_TURN_URL}?ttl=3600`, {
      headers: { Authorization: `Bearer ${HF_TOKEN}` },
    });
    if (!response.ok) throw new Error(`turn credentials request failed: ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
      throw new Error('turn credentials response had no iceServers');
    }
    res.json(data);
  } catch (err) {
    console.error('[ice-servers] falling back to STUN-only:', err.message);
    res.json(STUN_ONLY_FALLBACK);
  }
});

// Optional LiveKit SFU (see 'livekit-token' below). Only enabled when all three
// vars are set; otherwise every client keeps using the peer-to-peer mesh. The
// SDK is required lazily so a deploy without these vars never depends on it.
const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;
const livekitEnabled = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
const AccessToken = livekitEnabled ? require('livekit-server-sdk').AccessToken : null;

// The web app talks to this server same-origin, so CORS never applies to
// it — this only matters for the companion Electron desktop client, which
// loads its page via file:// (no origin to be "same" with) and must
// connect explicitly. There are no cookies/auth here, just ephemeral
// in-memory room state, so a wide-open origin doesn't expose anything a
// same-origin policy would otherwise protect.
const io = new Server(server, {
  cors: { origin: '*' },
  // The default closes any upgrade that isn't Socket.IO's if nothing has been
  // written within a second — too short for the /sfu proxy below to reach the
  // SFU. Unclaimed upgrades are destroyed by the handler there instead.
  destroyUpgrade: false,
});

// Signaling for the SFU goes through this server too (wss://<this host>/sfu/rtc/…)
// so the browser only ever talks to the app's own origin: content blockers and
// network filters that flag the SFU's dynamic-DNS hostname never see it. Only the
// small signaling WebSocket and its HTTP probe are relayed — media still flows
// directly between the browser and the SFU over WebRTC. LiveKit itself refuses
// anything without a valid token, and only its /rtc endpoints are reachable here.
const SFU_PROXY_PREFIX = '/sfu';
const SFU_PROXY_CONNECT_TIMEOUT_MS = 10000;
const sfuTarget = (() => {
  if (!livekitEnabled) return null;
  try {
    const url = new URL(LIVEKIT_URL);
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    return { host: url.hostname, port: Number(url.port) || (secure ? 443 : 80), hostHeader: url.host, secure };
  } catch {
    return null;
  }
})();

function sfuProxyPath(url) {
  if (!sfuTarget || !url.startsWith(`${SFU_PROXY_PREFIX}/rtc`)) return null;
  return url.slice(SFU_PROXY_PREFIX.length);
}

app.use(SFU_PROXY_PREFIX, (req, res, next) => {
  const path = sfuProxyPath(`${SFU_PROXY_PREFIX}${req.url}`);
  if (!path) return next();
  const headers = { ...req.headers, host: sfuTarget.hostHeader };
  const upstream = (sfuTarget.secure ? https : http).request(
    { host: sfuTarget.host, port: sfuTarget.port, path, method: req.method, headers, servername: sfuTarget.host, timeout: SFU_PROXY_CONNECT_TIMEOUT_MS },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res);
    }
  );
  upstream.on('timeout', () => upstream.destroy(new Error('sfu proxy timeout')));
  upstream.on('error', () => {
    if (!res.headersSent) res.status(502).end();
    else res.destroy();
  });
  req.pipe(upstream);
});

server.on('upgrade', (req, socket, head) => {
  const path = sfuProxyPath(req.url);
  if (!path) {
    if (!req.url.startsWith('/socket.io/')) socket.destroy();
    return;
  }
  const options = { host: sfuTarget.host, port: sfuTarget.port, servername: sfuTarget.host, timeout: SFU_PROXY_CONNECT_TIMEOUT_MS };
  const upstream = sfuTarget.secure ? tls.connect(options) : net.connect(options);
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.once(sfuTarget.secure ? 'secureConnect' : 'connect', () => {
    upstream.setTimeout(0);
    let requestHead = `${req.method} ${path} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = name.toLowerCase() === 'host' ? sfuTarget.hostHeader : req.rawHeaders[i + 1];
      requestHead += `${name}: ${value}\r\n`;
    }
    upstream.write(`${requestHead}\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('timeout', close);
  upstream.on('error', close);
  upstream.on('close', close);
  socket.on('error', close);
  socket.on('close', close);
});

// Baseline response headers. Deliberately not a full CSP: SUPABASE_URL and
// LIVEKIT_URL are only known at runtime (env vars) and the web build imports
// supabase-js from a CDN (see auth.js) — getting a CSP's allowlist wrong
// there fails closed (breaks auth/streaming) rather than open, so that needs
// its own careful pass with live verification, not a drive-by add here.
// Electron never requests pages from this server (loadFile() via file://,
// with its own CSP baked into index.html), so none of this touches it.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Serve static frontend files
app.use(express.static('public'));

// roomId -> Map<socket.id, { username, avatar, clientId, userId, verified, sharing }>
const rooms = new Map();

const MAX_ROOM_ID_LENGTH = 64;
const MAX_USERNAME_LENGTH = 50;
const MAX_CLIENT_ID_LENGTH = 100;
const MAX_ACCESS_TOKEN_LENGTH = 4096;
const MAX_CHAT_MESSAGE_LENGTH = 500;
const PURPOSES = ['screen', 'webcam', 'voice'];
// Events whose handlers take only a callback, or check their payload themselves.
const SELF_CHECKING_EVENTS = new Set(['livekit-token', 'livekit-native-token', 'livekit-watch-token']);

function isValidRoomId(roomId) {
  return typeof roomId === 'string' && roomId.length > 0 && roomId.length <= MAX_ROOM_ID_LENGTH;
}

function isValidUsername(username) {
  return typeof username === 'string' && username.trim().length > 0 && username.length <= MAX_USERNAME_LENGTH;
}

// Opaque per-browser id (see lobby.js) — not an account, just enough to tell
// "the same browser rejoining" apart from "someone else picked the same
// name". Optional: older/unpatched clients that don't send one simply don't
// get deduped, same as before.
function isValidClientId(clientId) {
  return typeof clientId === 'string' && clientId.length > 0 && clientId.length <= MAX_CLIENT_ID_LENGTH;
}

function isValidAccessToken(accessToken) {
  return typeof accessToken === 'string' && accessToken.length > 0 && accessToken.length <= MAX_ACCESS_TOKEN_LENGTH;
}

// Verifies a Supabase access token against Supabase's own auth server —
// simpler and safer than reimplementing JWT signature/expiry checks here.
// Never throws: a bad/expired token or a network hiccup just means "not
// verified", not a rejected join.
async function verifyAccount(accessToken) {
  if (!supabase || !isValidAccessToken(accessToken)) return null;
  try {
    const { data, error } = await supabase.auth.getUser(accessToken);
    if (error || !data?.user) return null;
    const meta = data.user.user_metadata || {};
    return {
      userId: data.user.id,
      username: meta.username || data.user.email?.split('@')[0],
      avatar: safeAvatarUrl(meta.avatar_url),
    };
  } catch (err) {
    console.error('Failed to verify Supabase access token:', err);
    return null;
  }
}

// user_metadata is editable by the account itself, so its avatar_url is only
// relayed to other clients when it points into this project's avatars bucket —
// otherwise anyone could make every viewer's browser fetch an arbitrary URL.
function safeAvatarUrl(url) {
  const prefix = `${SUPABASE_URL}/storage/v1/object/public/avatars/`;
  return typeof url === 'string' && url.length <= 300 && url.startsWith(prefix) ? url : null;
}

function isValidChatMessage(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= MAX_CHAT_MESSAGE_LENGTH;
}

// Stores a chat message as the account that sent it, through the post_message
// RPC (see supabase/migrations/0003_messages.sql) called with the sender's own
// token so RLS/auth.uid() decide whether they may post there. Best-effort by
// design: the message was already broadcast, so a failure (or a guest, or a
// room that isn't a server channel) only means it won't be in the history.
function clientAs(accessToken) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function persistChatMessage(channelId, text, accessToken) {
  if (!supabase || !isValidAccessToken(accessToken)) return;
  try {
    const asUser = clientAs(accessToken);
    const { error } = await asUser.rpc('post_message', { target_channel_id: channelId, body: text });
    if (error) console.error('Failed to store chat message:', error.message);
  } catch (err) {
    console.error('Failed to store chat message:', err);
  }
}

// Whether this account belongs to the server that owns `channelId`. The
// `channels` SELECT policy only returns rows of servers the caller is a member
// of, so a row coming back is the membership check. Any failure means "no".
async function canAccessChannel(accessToken, channelId) {
  if (!supabase || !isValidAccessToken(accessToken)) return false;
  try {
    const { data, error } = await clientAs(accessToken).from('channels').select('id').eq('id', channelId).limit(1);
    return !error && Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.error('Failed to check channel membership:', err);
    return false;
  }
}

function isValidPurpose(purpose) {
  return PURPOSES.includes(purpose);
}

// Small per-socket, per-event sliding-window limiter — independent buckets so
// a burst on one event (e.g. ICE candidates trickling in on 'signal') can
// never starve another (e.g. 'chat-message'). Thresholds below are sized off
// real worst-case legitimate bursts, not typical usage, specifically so this
// never trips during normal use — it's here for abuse/flood cases only.
function rateLimited(socket, bucket, max, windowMs) {
  socket.data.rateLimits ??= new Map();
  const now = Date.now();
  const recent = (socket.data.rateLimits.get(bucket) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  socket.data.rateLimits.set(bucket, recent);
  return recent.length > max;
}

// Who's currently active in a given channel (= roomId here — see the `rooms`
// map above; "room" in this file is "channel" in the UI/DB sense): in its
// voice call and/or sharing their screen. `screen` marks a live stream, which
// is what the home view's "ao vivo" badge and the sidebar are driven by.
// Used both for a new watcher's initial snapshot and for live updates
// broadcast to 'watch:<channelId>' — see 'watch-server' below.
function getVoiceOccupants(roomId) {
  const room = rooms.get(roomId);
  if (!room) return [];
  return Array.from(room.entries())
    .filter(([, info]) => info.sharing.voice || info.sharing.screen)
    .map(([id, info]) => ({ id, username: info.username, avatar: info.avatar, verified: info.verified, screen: info.sharing.screen }));
}

function broadcastVoiceOccupancy(roomId) {
  io.to(`watch:${roomId}`).emit('voice-occupancy', { channelId: roomId, occupants: getVoiceOccupants(roomId) });
}

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // The handlers below destructure their payload, and a throw inside one takes
  // the whole process (every room) down, so a non-object never reaches them.
  socket.use(([event, payload], next) => {
    if (SELF_CHECKING_EVENTS.has(event) || (payload && typeof payload === 'object')) next();
  });

  socket.on('join-room', async ({ roomId, username, clientId, accessToken }) => {
    // A channel switch disconnects+reconnects the socket and rejoins on
    // 'connect' (see lobby.js), so a fast round of switching is legitimate —
    // sized well above that, this is only for a scripted join-spam loop.
    if (rateLimited(socket, 'join-room', 20, 10000)) return;
    if (!isValidRoomId(roomId) || !isValidUsername(username)) return;
    const safeClientId = isValidClientId(clientId) ? clientId : null;

    // A verified account overrides the free-typed username with the
    // Discord identity itself — that's the whole point, it can't be
    // spoofed. Not signed in (or verification failed) just means "guest",
    // never a rejected join.
    const account = await verifyAccount(accessToken);
    // They left while we were verifying: 'disconnect' already ran and found
    // nothing to clean up, so adding them now would leave a ghost in the room.
    if (!socket.connected) return;
    const userId = account?.userId ?? null;
    const finalUsername = account?.username || username;

    socket.join(roomId);
    // Own chat feed, same as any 'view-channel' target (see below) — entering
    // a room always means viewing its own chat by default, until you peek at
    // a different channel while staying connected here (voice, share, etc.).
    socket.join(`chat:${roomId}`);
    socket.data.roomId = roomId;
    socket.data.username = finalUsername;
    socket.data.userId = userId;
    socket.data.avatar = account?.avatar ?? null;
    // Fallback for persisting chat from clients that don't send a fresh token
    // with each message (older builds); it expires, per-message tokens don't.
    socket.data.accessToken = account ? accessToken : null;

    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    const room = rooms.get(roomId);

    // The same identity rejoining — evict its previous entry instead of
    // piling up ghost copies of yourself. A verified userId wins when
    // present (it survives a different browser/device); otherwise fall
    // back to the per-browser clientId, same as before accounts existed.
    // Disconnecting the stale socket runs its own 'disconnect' cleanup and
    // tells the rest of the room that id left; the explicit room.delete()
    // here just makes sure this join's own 'existing-peers' snapshot
    // (built right below) doesn't include it too.
    for (const [id, info] of room) {
      if (id === socket.id) continue;
      const sameAccount = userId && info.userId === userId;
      const sameBrowser = safeClientId && info.clientId === safeClientId;
      if (sameAccount || sameBrowser) {
        io.sockets.sockets.get(id)?.disconnect(true);
        room.delete(id);
      }
    }

    // Tell the newly joined peer who is already in the room, including
    // which purposes (screen/webcam) each of them is currently sharing.
    socket.emit(
      'existing-peers',
      Array.from(room, ([id, info]) => ({ id, username: info.username, avatar: info.avatar, sharing: info.sharing, verified: info.verified }))
    );

    room.set(socket.id, {
      username: finalUsername,
      avatar: account?.avatar ?? null,
      clientId: safeClientId,
      userId,
      verified: Boolean(account),
      sharing: { screen: false, webcam: false, voice: false },
    });

    // Announce the new peer to everyone already in the room
    socket.to(roomId).emit('viewer-joined', { id: socket.id, username: finalUsername, avatar: account?.avatar ?? null, verified: Boolean(account) });
  });

  // A signed-in client changed their profile picture mid-session. The token is
  // re-verified (never trusting the client's word for who it is or what the
  // URL is) and must belong to the same account this socket joined as.
  socket.on('profile-updated', async ({ accessToken }) => {
    if (rateLimited(socket, 'profile-updated', 5, 10000)) return;
    const { roomId, userId } = socket.data;
    if (!roomId || !userId) return;
    const account = await verifyAccount(accessToken);
    if (account?.userId !== userId) return;
    const info = rooms.get(roomId)?.get(socket.id);
    if (!info) return;
    info.avatar = account.avatar;
    socket.data.avatar = account.avatar;
    if (account.username) {
      info.username = account.username;
      socket.data.username = account.username;
    }
    // 'peer-avatar' is what clients from before renames existed listen for.
    io.to(roomId).emit('peer-avatar', { username: info.username, avatar: account.avatar });
    io.to(roomId).emit('peer-profile', { id: socket.id, username: info.username, avatar: account.avatar });
    broadcastVoiceOccupancy(roomId);
  });

  // Relay WebRTC offer/answer/ICE-candidate messages between two specific
  // peers. Every socket implicitly has its own room named after its id,
  // so io.to(to) reaches exactly that one client — but only after we
  // confirm `to` is actually a peer in the sender's own room, otherwise
  // any client could push fabricated signals at any other socket on the
  // server regardless of room membership. `purpose` tags which of the
  // sender's two peer connections (screen/webcam) this signal belongs to,
  // relayed as-is so the recipient can route it to the matching connection.
  socket.on('signal', ({ to, purpose, data }) => {
    // Trickle ICE alone can legitimately fire dozens of these per new peer
    // connection, multiplied by every purpose/peer a busy room join sets up
    // at once — sized well above that worst case so real WebRTC negotiation
    // is never the thing that trips this; it's here for a flood aimed at one
    // target.
    if (rateLimited(socket, 'signal', 400, 10000)) return;
    const targetSocket = io.sockets.sockets.get(to);
    if (!targetSocket || !socket.data.roomId || targetSocket.data.roomId !== socket.data.roomId) return;
    if (!isValidPurpose(purpose)) return;
    io.to(to).emit('signal', { from: socket.id, purpose, data });
  });

  socket.on('share-status', ({ purpose, isSharing }) => {
    if (rateLimited(socket, 'share-status', 30, 10000)) return;
    const { roomId } = socket.data;
    const room = roomId && rooms.get(roomId);
    const info = room && room.get(socket.id);
    if (!info || !isValidPurpose(purpose)) return;

    info.sharing[purpose] = Boolean(isSharing);
    socket.to(roomId).emit('peer-share-status', { id: socket.id, purpose, isSharing: info.sharing[purpose] });
    if (purpose === 'voice' || purpose === 'screen') broadcastVoiceOccupancy(roomId);
  });

  // A sidebar viewer telling us which channels it wants live voice-occupancy
  // updates for (Discord-style "who's in this voice channel" nested under
  // each row) — see lobby.js's refreshChannels. Not scoped to the caller's
  // own joined room: this is for channels the client is only *looking at*,
  // possibly none of which it's actually connected to. Replaces whatever
  // set it was previously watching (a fresh full list every time, not a
  // diff) since a channel switch fully reconnects the socket anyway,
  // wiping any previous 'watch:' room membership.
  socket.on('watch-server', ({ channelIds }) => {
    if (rateLimited(socket, 'watch-server', 20, 10000)) return;
    if (!Array.isArray(channelIds)) return;
    const validIds = channelIds.filter(isValidRoomId).slice(0, 200);

    [...socket.rooms].filter((r) => r.startsWith('watch:')).forEach((r) => socket.leave(r));
    validIds.forEach((id) => socket.join(`watch:${id}`));

    socket.emit('voice-occupancy-snapshot', validIds.map((id) => ({ channelId: id, occupants: getVoiceOccupants(id) })));
  });

  // Hands a room member the URL + a join token for the LiveKit SFU. The
  // socket's own room is the only one it can get a token for, and its socket
  // id is the LiveKit identity, so a client's media and its presence here line
  // up 1:1. `{ enabled: false }` (no LiveKit configured, or not in a room)
  // tells the client to use the peer-to-peer mesh instead.
  socket.on('livekit-token', async (ack) => {
    if (typeof ack !== 'function') return;
    // Requested on every (re)join — a fast run of channel switches can fire
    // this a few times in a row legitimately; sized above that.
    if (rateLimited(socket, 'livekit-token', 15, 10000)) return;
    const { roomId, username } = socket.data;
    if (!livekitEnabled || !roomId) return ack({ enabled: false });
    try {
      const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: socket.id,
        name: username,
        ttl: '6h',
      });
      token.addGrant({ room: roomId, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
      ack({ enabled: true, url: LIVEKIT_URL, token: await token.toJwt() });
    } catch (err) {
      console.error('[livekit-token] failed, client falls back to mesh:', err.message);
      ack({ enabled: false });
    }
  });

  // The desktop app's native capture helper publishes the screen video as its
  // own LiveKit participant (it is a separate process; reusing the socket's
  // identity would kick the app's own connection). Identity is the socket id
  // plus '~screen', which viewers map back to the sharer (sfu.js peerOf). It can
  // publish into the socket's own room and nothing else, and subscribes to nothing.
  socket.on('livekit-native-token', async (ack) => {
    if (typeof ack !== 'function') return;
    if (rateLimited(socket, 'livekit-native-token', 10, 10000)) return ack({ enabled: false });
    const { roomId, username } = socket.data;
    if (!livekitEnabled || !roomId) return ack({ enabled: false });
    try {
      const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: `${socket.id}~screen`,
        name: username,
        ttl: '6h',
      });
      token.addGrant({ room: roomId, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false });
      ack({ enabled: true, url: LIVEKIT_URL, token: await token.toJwt() });
    } catch (err) {
      console.error('[livekit-native-token] failed:', err.message);
      ack({ enabled: false });
    }
  });

  // A view-only token for a channel the socket is NOT in, so a server member
  // can watch a stream from wherever they are (see sfu.js's startRemoteWatch).
  // Only members of the channel's server get one (canAccessChannel), it can't
  // publish, and its identity is distinct from the socket's own so it never
  // collides with that socket's connection to its own room.
  socket.on('livekit-watch-token', async (payload, ack) => {
    if (typeof ack !== 'function') return;
    const { channelId, accessToken } = payload && typeof payload === 'object' ? payload : {};
    if (rateLimited(socket, 'livekit-watch-token', 10, 10000)) return ack({ enabled: false });
    if (!livekitEnabled || !isValidRoomId(channelId)) return ack({ enabled: false });
    const token = isValidAccessToken(accessToken) ? accessToken : socket.data.accessToken;
    if (!(await canAccessChannel(token, channelId))) return ack({ enabled: false, denied: true });
    try {
      const jwt = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: `watch:${socket.id}:${channelId}`,
        name: socket.data.username,
        ttl: '1h',
      });
      jwt.addGrant({ room: channelId, roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: false });
      ack({ enabled: true, url: LIVEKIT_URL, token: await jwt.toJwt() });
    } catch (err) {
      console.error('[livekit-watch-token] failed:', err.message);
      ack({ enabled: false });
    }
  });

  // A viewer telling one specific sharer whether it still wants a given
  // stream from them (the per-tile "hide this stream" toggle). Same
  // room-scoped target check as 'signal' — a client can only address peers
  // in its own room.
  socket.on('watch-status', ({ to, purpose, watching }) => {
    if (rateLimited(socket, 'watch-status', 60, 10000)) return;
    const targetSocket = io.sockets.sockets.get(to);
    if (!targetSocket || !socket.data.roomId || targetSocket.data.roomId !== socket.data.roomId) return;
    if (!isValidPurpose(purpose)) return;
    io.to(to).emit('watch-status', { from: socket.id, purpose, watching: Boolean(watching) });
  });

  // Lets a socket read (and post to) a channel's chat without actually
  // joining it as a room member — the "stay in voice, peek at a text
  // channel" case (see lobby.js's peekChannelChat). Distinct room namespace
  // ('chat:' prefix) from the real join-room membership, specifically so a
  // peek never also subscribes this socket to that channel's presence/
  // sharing broadcasts (those go to the bare channelId room, not this one) —
  // otherwise a friend starting a screen share in the channel you're just
  // glancing at would incorrectly show up in your own participant list.
  // Replaces whatever was previously being peeked at (always the full
  // current set, not a diff) but never drops the socket's own room's chat
  // feed, same as watch-server's pattern for the same reason.
  socket.on('view-channel', ({ channelId }) => {
    if (rateLimited(socket, 'view-channel', 30, 10000)) return;
    if (!isValidRoomId(channelId)) return;
    const ownChatRoom = socket.data.roomId ? `chat:${socket.data.roomId}` : null;
    [...socket.rooms].filter((r) => r.startsWith('chat:') && r !== ownChatRoom).forEach((r) => socket.leave(r));
    socket.join(`chat:${channelId}`);
  });

  // Chat for whichever channel the client says it's viewing (its own room by
  // default, or a peeked one — see 'view-channel' above), not implicitly
  // socket.data.roomId, since those can now differ. Echoed back to the
  // sender too (io.to, not socket.to) so rendering has a single path — the
  // client tells its own messages apart from others' by comparing `from` to
  // its own socket id. The room-membership check is what stops a client
  // from posting into a channel it hasn't actually joined or peeked at.
  socket.on('chat-message', ({ channelId, text, accessToken }) => {
    if (rateLimited(socket, 'chat-message', 15, 10000)) return;
    const { username } = socket.data;
    if (!isValidRoomId(channelId) || !isValidChatMessage(text) || !username) return;
    if (!socket.rooms.has(`chat:${channelId}`)) return;
    io.to(`chat:${channelId}`).emit('chat-message', { channelId, from: socket.id, username, avatar: socket.data.avatar, text: text.trim(), ts: Date.now() });
    persistChatMessage(channelId, text.trim(), isValidAccessToken(accessToken) ? accessToken : socket.data.accessToken);
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    const { roomId } = socket.data;
    if (roomId && rooms.has(roomId)) {
      const room = rooms.get(roomId);
      const leaving = room.get(socket.id);
      const wasListed = leaving?.sharing.voice || leaving?.sharing.screen;
      room.delete(socket.id);
      if (room.size === 0) rooms.delete(roomId);
      socket.to(roomId).emit('peer-left', socket.id);
      if (wasListed) broadcastVoiceOccupancy(roomId);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

module.exports = { app, server, io };