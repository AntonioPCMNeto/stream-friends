const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

// Its own file (so its own process and server): the membership check needs a
// Supabase to answer, so this runs against a tiny stand-in that behaves like
// the `channels` SELECT policy — rows only come back for a server's members.
const REST_PORT = 3994;
process.env.PORT = '3995';
process.env.SUPABASE_URL = `http://localhost:${REST_PORT}`;
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.LIVEKIT_URL = 'wss://sfu.example.test:8443';
process.env.LIVEKIT_API_KEY = 'testkey';
process.env.LIVEKIT_API_SECRET = 'test-secret-that-is-long-enough-for-hs256-0123456789';

const MEMBER_CHANNELS = { 'token-member': ['chan-ok'] };
// What migration 0005's is_server_channel() would say; 'no-rpc' stands for a
// database where it isn't applied yet.
const SERVER_CHANNELS = ['chan-ok', 'no-rpc'];

const restServer = http.createServer((req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const url = new URL(req.url, 'http://x');
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/rest/v1/channels') {
    const wanted = (url.searchParams.get('id') || '').replace(/^eq\./, '');
    const allowed = MEMBER_CHANNELS[token] || [];
    res.end(JSON.stringify(allowed.filter((id) => !wanted || id === wanted).map((id) => ({ id }))));
  } else if (url.pathname === '/rest/v1/rpc/is_server_channel') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const id = JSON.parse(body).target_channel_id;
      if (id === 'stalled') return;
      if (id === 'no-rpc') res.statusCode = 404;
      res.end(JSON.stringify(id === 'no-rpc' ? { message: 'function not found' } : SERVER_CHANNELS.includes(id)));
    });
  } else if (url.pathname === '/auth/v1/user' && token === 'token-slow') {
    setTimeout(() => res.end(JSON.stringify({ id: 'user-slow', email: 'slow@example.test', user_metadata: {} })), 300);
  } else if (url.pathname === '/auth/v1/user') {
    res.statusCode = 401;
    res.end(JSON.stringify({ msg: 'invalid token' }));
  } else {
    res.statusCode = 404;
    res.end('{}');
  }
});

const { server, io } = require('../server');
const { TokenVerifier } = require('livekit-server-sdk');
const { io: ioc } = require('socket.io-client');

const URL_ = 'http://localhost:3995';

function connect() {
  return new Promise((resolve) => {
    const socket = ioc(URL_, { forceNew: true });
    socket.on('connect', () => resolve(socket));
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const askWatch = (socket, payload) => new Promise((resolve) => socket.emit('livekit-watch-token', payload, resolve));
const next = (socket, event) => new Promise((resolve) => socket.once(event, resolve));
const inChat = (socket, channelId) => io.sockets.sockets.get(socket.id)?.rooms.has(`chat:${channelId}`);

async function until(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${condition}`);
    await wait(10);
  }
}

test.before(() => new Promise((resolve) => restServer.listen(REST_PORT, resolve)));

test('a member gets a view-only token for a channel they are not in', async () => {
  const bob = await connect();
  bob.emit('join-room', { roomId: 'elsewhere', username: 'Bob' });
  await wait(100);

  const reply = await askWatch(bob, { channelId: 'chan-ok', accessToken: 'token-member' });
  assert.strictEqual(reply.enabled, true);
  assert.strictEqual(reply.url, 'wss://sfu.example.test:8443');

  const claims = await new TokenVerifier(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET).verify(reply.token);
  assert.strictEqual(claims.sub, `watch:${bob.id}:chan-ok`, 'identity must not collide with the socket\'s own connection');
  assert.strictEqual(claims.video.room, 'chan-ok', 'the token is for the watched channel, not the socket\'s own room');
  assert.strictEqual(claims.video.roomJoin, true);
  assert.strictEqual(claims.video.canSubscribe, true);
  assert.strictEqual(claims.video.canPublish, false, 'a watcher must never publish');
  assert.strictEqual(claims.video.canPublishData, false);

  bob.close();
});

test('a non-member, a guest and a missing token are all refused', async () => {
  const eve = await connect();
  assert.deepStrictEqual(await askWatch(eve, { channelId: 'chan-ok', accessToken: 'token-stranger' }), { enabled: false, denied: true });
  assert.deepStrictEqual(await askWatch(eve, { channelId: 'chan-ok' }), { enabled: false, denied: true });
  assert.deepStrictEqual(await askWatch(eve, { channelId: 'chan-other', accessToken: 'token-member' }), { enabled: false, denied: true }, 'a member of one server has no access to another channel');
  eve.close();
});

test('malformed requests are refused without touching Supabase', async () => {
  const eve = await connect();
  assert.deepStrictEqual(await askWatch(eve, { channelId: 'x'.repeat(65), accessToken: 'token-member' }), { enabled: false });
  assert.deepStrictEqual(await askWatch(eve, { channelId: 42, accessToken: 'token-member' }), { enabled: false });
  assert.deepStrictEqual(await askWatch(eve, undefined), { enabled: false });
  eve.close();
});

test('livekit-watch-token is rate limited', async () => {
  const eve = await connect();
  const replies = [];
  for (let i = 0; i < 14; i++) replies.push(await askWatch(eve, { channelId: 'chan-ok', accessToken: 'token-stranger' }));
  assert.strictEqual(replies.slice(0, 10).every((r) => r.denied === true), true);
  assert.strictEqual(replies.slice(10).every((r) => r.enabled === false && r.denied === undefined), true, 'past the limit the check is skipped entirely');
  eve.close();
});

test('voice-occupancy tells watchers which socket is sharing', async () => {
  const alice = await connect();
  const watcher = await connect();
  const joined = next(alice, 'existing-peers');
  alice.emit('join-room', { roomId: 'live-room', username: 'Alice' });
  await joined;

  const watching = next(watcher, 'voice-occupancy-snapshot');
  watcher.emit('watch-server', { channelIds: ['live-room'] });
  await watching;

  const update = next(watcher, 'voice-occupancy');
  alice.emit('share-status', { purpose: 'screen', isSharing: true });
  const { channelId, occupants } = await update;

  assert.strictEqual(channelId, 'live-room');
  assert.deepStrictEqual(occupants.map((o) => ({ id: o.id, username: o.username, screen: o.screen })), [{ id: alice.id, username: 'Alice', screen: true }]);

  alice.close();
  watcher.close();
});

test('disconnecting while the account is being verified leaves nobody behind', async () => {
  const quitter = await connect();
  quitter.emit('join-room', { roomId: 'ghost-room', username: 'Quitter', accessToken: 'token-slow' });
  await wait(100);
  quitter.close();
  await wait(400);

  const observer = await connect();
  const peers = new Promise((resolve) => observer.once('existing-peers', resolve));
  observer.emit('join-room', { roomId: 'ghost-room', username: 'Observer' });
  assert.deepStrictEqual(await peers, []);

  observer.close();
});

// Joins (or peeks at) a channel and records what the socket is told about its chat.
async function chatter(roomId, accessToken) {
  const socket = await connect();
  socket.heard = [];
  socket.denied = [];
  socket.on('chat-message', (m) => socket.heard.push(m.text));
  socket.on('chat-denied', (d) => socket.denied.push(d.channelId));
  const joined = next(socket, 'existing-peers');
  socket.emit('join-room', { roomId, username: roomId, accessToken });
  socket.peers = await joined;
  await until(() => socket.denied.length || inChat(socket, roomId));
  return socket;
}

test('a server channel keeps its chat for members, while the room stays open', async () => {
  const member = await chatter('chan-ok', 'token-member');
  const guest = await chatter('chan-ok');
  const peeker = await chatter('somewhere', 'token-stranger');
  peeker.emit('view-channel', { channelId: 'chan-ok', accessToken: 'token-stranger' });
  await until(() => peeker.denied.length);

  assert.strictEqual(guest.peers.length, 1, 'the guest still gets into the room');
  assert.deepStrictEqual([member.denied, guest.denied, peeker.denied], [[], ['chan-ok'], ['chan-ok']]);

  member.emit('chat-message', { channelId: 'chan-ok', text: 'members only' });
  guest.emit('chat-message', { channelId: 'chan-ok', text: 'from a guest' });
  await until(() => member.heard.length);
  await wait(150);
  assert.deepStrictEqual([member.heard, guest.heard, peeker.heard], [['members only'], [], []]);

  [member, guest, peeker].forEach((s) => s.close());
});

test('a member can peek at their channel, even without resending a token', async () => {
  const member = await chatter('lounge', 'token-member');
  member.emit('view-channel', { channelId: 'chan-ok' });
  await until(() => inChat(member, 'chan-ok'));
  member.emit('chat-message', { channelId: 'chan-ok', text: 'peeking' });
  await until(() => member.heard.length);
  assert.deepStrictEqual([member.denied, member.heard], [[], ['peeking']]);
  member.close();
});

test('chat stays open in ad-hoc rooms, and before the migration is applied', async () => {
  for (const roomId of ['adhoc-room', 'no-rpc']) {
    const guest = await chatter(roomId);
    guest.emit('chat-message', { channelId: roomId, text: 'hi' });
    await until(() => guest.heard.length);
    assert.deepStrictEqual([guest.denied, guest.heard], [[], ['hi']], roomId);
    guest.close();
  }
});

test('a stalled channel lookup holds up the chat, never the join', async () => {
  const guest = await connect();
  const joined = next(guest, 'existing-peers');
  const started = Date.now();
  guest.emit('join-room', { roomId: 'stalled', username: 'Guest' });
  await joined;

  assert.ok(Date.now() - started < 1500, 'the join did not wait for the lookup');
  await until(() => inChat(guest, 'stalled'), 6000);
  guest.close();
});

test.after(() => {
  io.close();
  server.close();
  restServer.closeAllConnections();
  restServer.close();
});
