
const $ = (id) => document.getElementById(id);
const stage = $('stage');
const main = $('main');

const els = {
  dot: $('dot'),
  statusText: $('statusText'),

  // Dashboard
  dashboard: $('dashboard'),
  createCodeInput: $('createCodeInput'),
  createRoomBtn: $('createRoomBtn'),
  joinInput: $('joinInput'),
  joinRoomBtn: $('joinRoomBtn'),
  waitingBox: $('waitingBox'),
  waitingTitle: $('waitingTitle'),
  waitingDesc: $('waitingDesc'),
  cancelRequestBtn: $('cancelRequestBtn'),

  // Workspace
  workspace: $('workspace'),
  activeRoomCode: $('activeRoomCode'),
  roleBadge: $('roleBadge'),
  memberCountPill: $('memberCountPill'),
  toggleOthersBtn: $('toggleOthersBtn'),
  toggleSelfCardBtn: $('toggleSelfCardBtn'),
  copyCodeBtn: $('copyCodeBtn'),
  copyLinkBtn: $('copyLinkBtn'),
  leaveRoomBtn: $('leaveRoomBtn'),
  requestsPanel: $('requestsPanel'),
  requestList: $('requestList'),

  // Stage & Self PiP
  pinStage: $('pinStage'),
  unpinTopBtn: $('unpinTopBtn'),
  pinVideo: $('pinVideo'),
  pinAvatarWrap: $('pinAvatarWrap'),
  sharing: $('sharing'),
  stopShare: $('stopShare'),
  chip: $('chip'),
  hiddenCardsPill: $('hiddenCardsPill'),
  tiles: $('tiles'),

  // All Room Members List Panel below stream screen
  membersPanel: $('membersPanel'),
  membersHeader: $('membersHeader'),
  membersBadgeCount: $('membersBadgeCount'),
  panelToggleOthersBtn: $('panelToggleOthersBtn'),
  membersList: $('membersList'),

  selfPip: $('selfPip'),
  selfVideo: $('selfVideo'),
  selfPipAvatar: $('selfPipAvatar'),
  selfPipLabel: $('selfPipLabel'),
  pinSelfBtn: $('pinSelfBtn'),
  hideSelfBtn: $('hideSelfBtn'),
  showSelfPill: $('showSelfPill'),

  // Controls
  seek: $('seek'),
  back: $('back'),
  toggle: $('toggle'),
  fwd: $('fwd'),
  vol: $('vol'),
  time: $('time'),
  mic: $('mic'),
  cam: $('cam'),
  screen: $('screen'),
  fileBtn: $('fileBtn'),
  fs: $('fs'),
  file: $('file'),
  log: $('log'),
};

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const SELF_HIDDEN_KEY = 'together_self_card_hidden';
const OTHERS_HIDDEN_KEY = 'together_other_cards_hidden';

let ws = null;
let selfId = null;
let selfSub = null;
let currentRoomCode = null;
let isAdmin = false;
let members = []; // [{ id, sub, name, picture, isAdmin }]
let pendingRequests = []; // [{ id, sub, name, picture }]
let pinnedMemberId = null;
let selfCardHidden = localStorage.getItem(SELF_HIDDEN_KEY) === '1';
let otherCardsHidden = localStorage.getItem(OTHERS_HIDDEN_KEY) === '1';
let roomMuted = false; // Universal mute state active for all room audio & video playback
const hiddenMemberIds = new Set(); // Individual member IDs whose stage profile cards are hidden

// Multi-peer mesh: peerId -> { pc, channel, polite, makingOffer, ignoreOffer, streams: Map<streamId, MediaStream> }
const peers = new Map();

let stateTimer = null;
let blobUrl = null;
let needsTap = false;
let scrubbing = false;

const localStreams = new Map(); // 'mic' | 'cam' | 'screen' | 'file' -> MediaStream
let activeStream = null; // { ownerId, ownerName, kind: 'file' | 'screen', name, streamId }
let playerState = { position: 0, duration: 0, paused: true, at: 0 };

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const log = (text) => { els.log.textContent = text; };
const isMine = () => !!activeStream && activeStream.ownerId === selfId;
const isMyFile = () => isMine() && activeStream.kind === 'file';

function initialsOf(name) {
  return (name || 'M')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('') || 'M';
}

function isValidAvatarUrl(url) {
  return typeof url === 'string' && /^(https?:\/\/|\/)/i.test(url.trim());
}

function makeAvatarEl(picture, name, imgClass = 'avatar', fallbackClass = 'avatar-fallback') {
  const wrap = document.createDocumentFragment();
  const displayName = (name || 'Member').trim();
  const fallback = document.createElement('span');
  fallback.className = fallbackClass;
  fallback.textContent = initialsOf(displayName);

  if (isValidAvatarUrl(picture)) {
    const img = document.createElement('img');
    if (imgClass) img.className = imgClass;
    img.alt = displayName;
    img.hidden = false;
    fallback.hidden = true;

    const showFallbackOnly = () => {
      img.removeAttribute('src');
      img.hidden = true;
      fallback.hidden = false;
    };

    img.onerror = showFallbackOnly;
    img.onload = () => {
      if (!img.naturalWidth) {
        showFallbackOnly();
      } else {
        img.hidden = false;
        fallback.hidden = true;
      }
    };
    img.src = picture.trim();
    wrap.appendChild(img);
    wrap.appendChild(fallback);
  } else {
    fallback.hidden = false;
    wrap.appendChild(fallback);
  }
  return wrap;
}

function extractRoomCode(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed, location.origin);
    const param = url.searchParams.get('room') || url.searchParams.get('code');
    if (param) return param.trim().toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length && /^[A-Za-z0-9]{4,12}$/.test(parts[parts.length - 1])) {
      return parts[parts.length - 1].toUpperCase();
    }
  } catch {
    // Treat as raw code
  }
  return trimmed.toUpperCase();
}

function setStatus(state, text) {
  els.dot.classList.remove('on', 'wait');
  if (state === 'on') els.dot.classList.add('on');
  if (state === 'wait') els.dot.classList.add('wait');
  els.statusText.textContent = text;
}

function setShareEnabled(on) {
  for (const b of [els.mic, els.cam, els.screen, els.fileBtn]) b.disabled = !on;
}

function showDashboard(waitingRoom = null) {
  els.dashboard.hidden = false;
  els.workspace.hidden = true;
  els.waitingBox.hidden = !waitingRoom;
  if (waitingRoom) {
    els.waitingTitle.textContent = `Waiting for admin approval to enter ${waitingRoom}…`;
    els.waitingDesc.textContent = 'The room host has been notified. You will enter automatically once approved.';
  }
  els.createRoomBtn.disabled = false;
  els.joinRoomBtn.disabled = false;
}

function showWorkspace(roomCode) {
  els.dashboard.hidden = true;
  els.waitingBox.hidden = true;
  els.workspace.hidden = false;
  els.activeRoomCode.textContent = roomCode;
  els.roleBadge.hidden = !isAdmin;
  setShareEnabled(true);
  renderSelfPip();
  renderTiles();
  renderStage();
  renderControls();
}

// ---------- Universal Audio Mute / Unmute (Active for All) ----------

function applyAudioMuteState() {
  // 1. Main stream video/audio element (when watching someone else's stream)
  if (activeStream && !isMine()) {
    main.muted = roomMuted;
  }

  // 2. Pinned remote video element
  if (pinnedMemberId && pinnedMemberId !== selfId) {
    els.pinVideo.muted = true;
  } else {
    els.pinVideo.muted = true;
  }

  // 3. All remote participant tile video/audio elements (keep running in hidden audio sink even if cards are hidden!)
  for (const card of els.tiles.children) {
    const vid = card.querySelector('video');
    if (vid) {
      vid.muted = true;
    }
  }
  for (const audioEl of remoteAudioContainer.children) {
    audioEl.muted = roomMuted;
  }

  // 4. Local microphone track mute toggle so mute/unmute works both for hearing and speaking
  const micStream = localStreams.get('mic');
  if (micStream) {
    for (const track of micStream.getAudioTracks()) {
      track.enabled = !roomMuted;
    }
  }

  renderControls();
}

// Hidden audio container ensures remote member audio continues uninterrupted even when their profile card is hidden
const remoteAudioContainer = document.createElement('div');
remoteAudioContainer.hidden = true;
remoteAudioContainer.setAttribute('aria-hidden', 'true');
document.body.appendChild(remoteAudioContainer);

function syncHiddenRemoteAudio() {
  const activePeerIds = new Set();
  for (const m of members) {
    if (m.id === selfId) continue;
    const entry = peers.get(m.id);
    if (!entry) continue;
    let remoteStream = null;
    for (const [streamId, s] of entry.streams) {
      if (activeStream && activeStream.ownerId === m.id && activeStream.streamId === streamId) continue;
      if (s.getAudioTracks().length > 0) {
        remoteStream = s;
        break;
      }
    }
    if (!remoteStream) continue;

    activePeerIds.add(m.id);
    let el = [...remoteAudioContainer.children].find((a) => a.dataset.memberId === m.id);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      el.dataset.memberId = m.id;
      remoteAudioContainer.appendChild(el);
    }
    if (el.srcObject !== remoteStream) {
      el.srcObject = remoteStream;
    }
    el.muted = roomMuted;
    el.play().catch(() => {});
  }

  for (const el of [...remoteAudioContainer.children]) {
    if (!activePeerIds.has(el.dataset.memberId)) {
      el.srcObject = null;
      el.remove();
    }
  }
}

// ---------- Responsive Card Auto-Arrangement (by Screen Size & Member Count, Max 6 Visible) ----------

function updateGridLayout() {
  const count = els.tiles.children.length;
  if (!stage.classList.contains('meet-mode')) return;

  const w = els.tiles.clientWidth || stage.clientWidth || window.innerWidth;
  const h = Math.max(240, (els.tiles.clientHeight || stage.clientHeight || 480) - 96);
  const visibleCount = Math.min(Math.max(count, 1), 6);

  let cols = 1;
  if (w < 540) {
    cols = visibleCount <= 2 ? 1 : 2;
  } else if (w < 920) {
    cols = visibleCount === 1 ? 1 : 2;
  } else {
    if (visibleCount === 1) cols = 1;
    else if (visibleCount <= 4) cols = 2;
    else cols = 3;
  }

  const visibleRows = Math.max(1, Math.ceil(visibleCount / cols));
  const gap = 14;
  const rowHeight = Math.max(130, Math.floor((h - gap * (visibleRows - 1)) / visibleRows));

  els.tiles.style.setProperty('--cols', String(cols));
  els.tiles.style.setProperty('--row-h', `${rowHeight}px`);
}

if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => updateGridLayout());
  ro.observe(stage);
}
window.addEventListener('resize', updateGridLayout);

// ---------- WebSocket & Persistent Room Session Lifecycle ----------

function ensureSocket() {
  return new Promise((resolve, reject) => {
    if (ws && ws.readyState === WebSocket.OPEN) return resolve(ws);
    if (ws && ws.readyState === WebSocket.CONNECTING) {
      ws.addEventListener('open', () => resolve(ws), { once: true });
      ws.addEventListener('error', () => reject(new Error('Could not connect to server.')), { once: true });
      return;
    }

    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);

    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('Connection error.'));

    ws.onclose = () => {
      const hadRoom = !!currentRoomCode;
      cleanupLocalMediaAndPeers();
      setStatus('wait', 'Reconnecting…');
      if (hadRoom) {
        setTimeout(() => {
          ensureSocket()
            .then((sock) => sock.send(JSON.stringify({ type: 'resume-session' })))
            .catch(() => {
              showDashboard(null);
              setStatus('off', 'Disconnected');
            });
        }, 1200);
      } else {
        showDashboard(null);
        setStatus('off', 'Disconnected');
      }
    };

    ws.onmessage = async (e) => {
      const msg = JSON.parse(e.data);
      switch (msg.type) {
        case 'no-active-session':
          setStatus('off', 'Ready');
          break;

        case 'join-pending':
          setStatus('wait', `Waiting for approval (${msg.room})`);
          showDashboard(msg.room);
          log(msg.message);
          break;

        case 'join-rejected':
          setStatus('off', 'Request declined');
          showDashboard(null);
          log(msg.reason || 'Your request to join was declined.');
          break;

        case 'kicked':
          cleanupFullSession();
          showDashboard(null);
          setStatus('off', 'Removed from room');
          log(msg.reason || 'You were removed from the room.');
          break;

        case 'left-room':
          cleanupFullSession();
          showDashboard(null);
          setStatus('off', 'Ready');
          log('You left the room.');
          break;

        case 'joined':
          selfId = msg.selfId;
          selfSub = msg.selfSub || window.__TOGETHER_ME__?.sub || null;
          currentRoomCode = msg.room;
          isAdmin = !!msg.isAdmin;
          pinnedMemberId = null;
          hiddenMemberIds.clear();
          members = msg.peers ? [...msg.peers, msg.you] : [msg.you];
          updateUrlRoomParam(msg.room);
          showWorkspace(msg.room);
          updateRosterStatus();
          renderRequestsAndBadges();
          renderSelfPip();
          renderTiles();
          renderStage();
          if (msg.rejoined) {
            log(`Reconnected to Room ${msg.room}.`);
          } else {
            log(isAdmin ? `Room ${msg.room} created. Share the code or invite link!` : `Joined Room ${msg.room}.`);
          }

          for (const p of (msg.peers || [])) {
            createPeerEntry(p.id, true);
          }
          break;

        case 'room-state':
          isAdmin = !!msg.isAdmin;
          members = msg.members || [];
          applySettings(msg.settings);
          pendingRequests = msg.pending || [];
          if (pinnedMemberId && !members.some((m) => m.id === pinnedMemberId)) {
            pinnedMemberId = null;
          }
          for (const id of [...hiddenMemberIds]) {
            if (!members.some((m) => m.id === id)) hiddenMemberIds.delete(id);
          }
          els.roleBadge.hidden = !isAdmin;
          updateRosterStatus();
          renderRequestsAndBadges();
          renderSelfPip();
          renderTiles();
          renderStage();
          break;

        case 'peer-joined': {
          const p = msg.peer;
          if (p && p.id !== selfId) {
            log(`${p.name} joined the room.`);
            createPeerEntry(p.id, false);
          }
          break;
        }

        case 'peer-left': {
          removePeerEntry(msg.peerId);
          hiddenMemberIds.delete(msg.peerId);
          if (pinnedMemberId === msg.peerId) pinnedMemberId = null;
          if (activeStream && activeStream.ownerId === msg.peerId) {
            activeStream = null;
            resetMain();
            renderControls();
          }
          renderTiles();
          renderStage();
          log(`${msg.name || 'A member'} disconnected.`);
          break;
        }

        case 'signal':
          await handleSignal(msg);
          break;

        case 'error':
          els.createRoomBtn.disabled = false;
          els.joinRoomBtn.disabled = false;
          log(msg.message);
          break;
      }
    };
  });
}

function updateRosterStatus() {
  if (!currentRoomCode) return;
  const count = members.length;
  setStatus('on', `In Room ${currentRoomCode}`);
  els.memberCountPill.textContent = `${count} ${count === 1 ? 'member' : 'members'}`;
}

function updateUrlRoomParam(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url.toString());
}

async function createRoom() {
  log('');
  els.createRoomBtn.disabled = true;
  try {
    const sock = await ensureSocket();
    const customCode = extractRoomCode(els.createCodeInput.value);
    sock.send(JSON.stringify({ type: 'create-room', room: customCode, settings: readPerms($('createPerms')) }));
  } catch (err) {
    els.createRoomBtn.disabled = false;
    log(err.message);
  }
}

async function requestJoinRoom(explicitCode) {
  log('');
  const code = extractRoomCode(explicitCode ?? els.joinInput.value);
  if (!code) {
    log('Please enter a room code or paste an invite link.');
    return;
  }
  els.joinInput.value = code;
  els.joinRoomBtn.disabled = true;
  try {
    const sock = await ensureSocket();
    sock.send(JSON.stringify({ type: 'request-join', room: code }));
  } catch (err) {
    els.joinRoomBtn.disabled = false;
    log(err.message);
  }
}

function cancelJoinRequest() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'cancel-request' }));
  }
  showDashboard(null);
  setStatus('off', 'Ready');
  log('Join request cancelled.');
}

function leaveRoom() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'leave-room' }));
  }
  cleanupFullSession();
  showDashboard(null);
  setStatus('off', 'Ready');
}

function cleanupLocalMediaAndPeers() {
  clearInterval(stateTimer);
  for (const name of [...localStreams.keys()]) {
    removeStream(name);
  }
  for (const peerId of [...peers.keys()]) {
    removePeerEntry(peerId);
  }
  remoteAudioContainer.innerHTML = '';
  activeStream = null;
  resetMain();
}

function cleanupFullSession() {
  cleanupLocalMediaAndPeers();
  pinnedMemberId = null;
  hiddenMemberIds.clear();
  currentRoomCode = null;
  selfId = null;
  isAdmin = false;
  members = [];
  pendingRequests = [];
  renderTiles();
  renderStage();
  renderControls();
  setShareEnabled(false);
  updateUrlRoomParam(null);
}

// ---------- Admin Join Requests Rendering ----------

function renderRequestsAndBadges() {
  if (isAdmin && pendingRequests.length > 0) {
    els.requestsPanel.hidden = false;
    els.requestList.innerHTML = '';
    for (const req of pendingRequests) {
      const item = document.createElement('div');
      item.className = 'request-item';
      item.appendChild(makeAvatarEl(req.picture, req.name));

      const nameSpan = document.createElement('span');
      nameSpan.textContent = req.name;
      nameSpan.style.fontWeight = '600';
      item.appendChild(nameSpan);

      const actions = document.createElement('div');
      actions.className = 'req-actions';

      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'approve-btn';
      approveBtn.textContent = 'Approve';
      approveBtn.onclick = () => ws?.send(JSON.stringify({ type: 'approve-join', targetId: req.id }));

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'reject-btn';
      rejectBtn.textContent = 'Reject';
      rejectBtn.onclick = () => ws?.send(JSON.stringify({ type: 'reject-join', targetId: req.id }));

      actions.appendChild(approveBtn);
      actions.appendChild(rejectBtn);
      item.appendChild(actions);
      els.requestList.appendChild(item);
    }
  } else {
    els.requestsPanel.hidden = true;
    els.requestList.innerHTML = '';
  }
}

// ---------- Hideable Self Card & Hideable Other Profile Cards ----------

function setSelfCardHidden(hidden) {
  selfCardHidden = !!hidden;
  localStorage.setItem(SELF_HIDDEN_KEY, selfCardHidden ? '1' : '0');
  renderSelfPip();
  renderMembersList();
}

function setOtherCardsHidden(hidden) {
  otherCardsHidden = !!hidden;
  localStorage.setItem(OTHERS_HIDDEN_KEY, otherCardsHidden ? '1' : '0');
  if (!otherCardsHidden) {
    hiddenMemberIds.clear();
  }
  renderTiles();
  renderStage();
}

function renderSelfPip() {
  const me = members.find((m) => m.id === selfId) || window.__TOGETHER_ME__ || { name: 'You', picture: null };
  const camStream = localStreams.get('cam');
  const hasCam = !!(camStream && camStream.getVideoTracks().length > 0);

  els.toggleSelfCardBtn.textContent = selfCardHidden ? 'Show Self Card' : 'Hide Self Card';
  els.toggleSelfCardBtn.classList.toggle('is-on', !selfCardHidden);

  els.selfPip.hidden = selfCardHidden;
  els.showSelfPill.hidden = !selfCardHidden;

  els.selfPip.classList.toggle('no-video', !hasCam);
  if (hasCam) {
    if (els.selfVideo.srcObject !== camStream) {
      els.selfVideo.srcObject = camStream;
    }
    els.selfVideo.play().catch(() => {});
  } else {
    els.selfVideo.srcObject = null;
  }

  els.selfPipAvatar.innerHTML = '';
  els.selfPipAvatar.appendChild(makeAvatarEl(me.picture, me.name, '', 'self-init'));
  els.selfPipLabel.textContent = `${me.name} (You)`;

  const isSelfPinned = !activeStream && pinnedMemberId === selfId;
  els.pinSelfBtn.title = isSelfPinned ? 'Unpin your screen' : 'Pin your screen';
}

// ---------- Multi-Peer WebRTC Mesh ----------

function signalTo(peerId, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'signal', to: peerId, ...payload }));
  }
}

function createPeerEntry(peerId, isPolite) {
  removePeerEntry(peerId);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const entry = {
    pc,
    channel: null,
    polite: isPolite,
    makingOffer: false,
    ignoreOffer: false,
    streams: new Map(),
  };
  peers.set(peerId, entry);

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) signalTo(peerId, { candidate });
  };

  pc.onnegotiationneeded = async () => {
    if (entry.makingOffer || pc.signalingState !== 'stable') return;
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      signalTo(peerId, { description: pc.localDescription });
    } catch (err) {
      console.error(err);
    } finally {
      entry.makingOffer = false;
    }
  };

  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] || new MediaStream([track]);
    if (!entry.streams.has(stream.id)) {
      entry.streams.set(stream.id, stream);
      stream.onremovetrack = () => {
        if (!stream.getTracks().length) {
          entry.streams.delete(stream.id);
          renderTiles();
          renderStage();
        }
      };
    }
    attachRemoteMain();
    renderTiles();
    renderStage();
  };

  pc.ondatachannel = ({ channel: ch }) => setupDataChannel(peerId, entry, ch);

  for (const stream of localStreams.values()) {
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }
  }

  if (!isPolite) {
    setupDataChannel(peerId, entry, pc.createDataChannel('sync'));
  }

  return entry;
}

function removePeerEntry(peerId) {
  const entry = peers.get(peerId);
  if (!entry) return;
  if (entry.channel) {
    entry.channel.onmessage = null;
    entry.channel.close();
  }
  entry.pc.close();
  peers.delete(peerId);
}

async function handleSignal({ from, description, candidate }) {
  if (!from) return;
  let entry = peers.get(from);
  if (!entry) {
    entry = createPeerEntry(from, true);
  }
  const { pc } = entry;
  try {
    if (description) {
      const collision = description.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription();
        signalTo(from, { description: pc.localDescription });
      }
    } else if (candidate) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        if (!entry.ignoreOffer) throw err;
      }
    }
  } catch (err) {
    console.error(err);
  }
}

// ---------- Data Channel Sync ----------

function setupDataChannel(peerId, entry, ch) {
  entry.channel = ch;
  ch.onopen = () => {
    clearInterval(stateTimer);
    stateTimer = setInterval(sendState, 1000);
    if (isMine()) {
      sendDataTo(ch, {
        t: 'stream-start',
        ownerId: selfId,
        ownerName: window.__TOGETHER_ME__?.name || 'Member',
        kind: activeStream.kind,
        streamId: activeStream.streamId,
        name: activeStream.name,
      });
      if (isMyFile()) {
        sendDataTo(ch, { t: 'state', position: main.currentTime, duration: main.duration || 0, paused: main.paused });
      }
    }
  };
  ch.onmessage = (e) => onData(peerId, JSON.parse(e.data));
}

function sendDataTo(ch, msg) {
  if (ch && ch.readyState === 'open') ch.send(JSON.stringify(msg));
}

function broadcastData(msg) {
  const raw = JSON.stringify(msg);
  for (const entry of peers.values()) {
    if (entry.channel && entry.channel.readyState === 'open') {
      entry.channel.send(raw);
    }
  }
}

function sendToPeer(peerId, msg) {
  const entry = peers.get(peerId);
  if (entry && entry.channel && entry.channel.readyState === 'open') {
    entry.channel.send(JSON.stringify(msg));
  }
}

function announceStream() {
  if (!isMine()) return;
  broadcastData({
    t: 'stream-start',
    ownerId: selfId,
    ownerName: window.__TOGETHER_ME__?.name || 'Member',
    kind: activeStream.kind,
    streamId: activeStream.streamId,
    name: activeStream.name,
  });
}

function sendState() {
  if (!isMyFile()) return;
  broadcastData({ t: 'state', position: main.currentTime, duration: main.duration || 0, paused: main.paused });
}

function onData(fromPeerId, m) {
  const senderMember = members.find((x) => x.id === fromPeerId);
  const senderName = m.ownerName || senderMember?.name || 'A member';

  switch (m.t) {
    case 'quality':
      setPeerQuality(fromPeerId, Number(m.h));
      break;
    case 'stream-start':
      takeStageForRemote();
      activeStream = {
        ownerId: fromPeerId,
        ownerName: senderName,
        kind: m.kind,
        name: m.name,
        streamId: m.streamId,
      };
      playerState = { position: 0, duration: 0, paused: true, at: performance.now() };
      attachRemoteMain();
      renderTiles();
      renderStage();
      renderControls();
      log(m.kind === 'screen' ? `${senderName} is sharing their screen.` : `${senderName} is streaming ${m.name}.`);
      break;

    case 'stream-stop':
      if (activeStream && activeStream.ownerId === fromPeerId) {
        const entry = peers.get(fromPeerId);
        if (entry) entry.streams.delete(activeStream.streamId);
        activeStream = null;
        resetMain();
        renderTiles();
        renderStage();
        renderControls();
      }
      break;

    case 'state':
      if (activeStream && activeStream.ownerId === fromPeerId) {
        playerState = { position: m.position, duration: m.duration, paused: m.paused, at: performance.now() };
        renderControls();
      }
      break;

    case 'cmd':
      if (isMyFile() && (senderMember?.isAdmin || senderMember?.perms?.control !== false)) applyCommand(m.action, m.value);
      break;
  }
}

// ---------- Playback Control ----------

function command(action, value) {
  if (activeStream?.kind !== 'file' || !can('control')) return;
  if (action === 'seek-rel') flash(value > 0 ? '10s ⏩' : '⏪ 10s');
  if (isMyFile()) return applyCommand(action, value);

  sendToPeer(activeStream.ownerId, { t: 'cmd', action, value });
  const p = playerState, pos = currentPos();
  if (action === 'toggle') playerState = { ...p, position: pos, paused: !p.paused, at: performance.now() };
  if (action === 'seek-rel') playerState = { ...p, position: clamp(pos + value, 0, p.duration || 0), at: performance.now() };
  if (action === 'seek-abs') playerState = { ...p, position: value, at: performance.now() };
  renderControls();
}

function applyCommand(action, value) {
  const dur = main.duration || 0;
  if (action === 'rate') main.playbackRate = value === 2 ? 2 : 1;
  if (action === 'toggle') { main.paused ? main.play().catch(() => {}) : main.pause(); }
  if (action === 'seek-rel') main.currentTime = clamp(main.currentTime + value, 0, dur);
  if (action === 'seek-abs') main.currentTime = clamp(value, 0, dur);
}

function currentPaused() { return isMyFile() ? main.paused : playerState.paused; }
function currentDur() { return isMyFile() ? (main.duration || 0) : playerState.duration; }
function currentPos() {
  if (isMyFile()) return main.currentTime;
  if (activeStream?.kind !== 'file') return 0;
  const p = playerState;
  if (p.paused) return p.position;
  return Math.min(p.duration || Infinity, p.position + (performance.now() - p.at) / 1000);
}

for (const ev of ['play', 'pause', 'seeked', 'ended', 'loadedmetadata']) {
  main.addEventListener(ev, () => { if (isMyFile()) { renderControls(); sendState(); } });
}
main.addEventListener('timeupdate', () => { if (isMyFile()) renderTime(); });

// ---------- Stage Ownership ----------

function resetMain() {
  main.pause();
  main.srcObject = null;
  main.removeAttribute('src');
  main.load();
  if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
  needsTap = false;
}

function takeStageForMe() {
  if (isMine()) stopMyStream(false);
  else if (activeStream) {
    const entry = peers.get(activeStream.ownerId);
    if (entry) entry.streams.delete(activeStream.streamId);
  }
  activeStream = null;
  resetMain();
}

function takeStageForRemote() {
  if (isMine()) stopMyStream(false);
  else if (activeStream) {
    const entry = peers.get(activeStream.ownerId);
    if (entry) entry.streams.delete(activeStream.streamId);
  }
  activeStream = null;
  resetMain();
}

function stopMyStream(announce = true) {
  if (!isMine()) return;
  removeStream(activeStream.kind);
  activeStream = null;
  resetMain();
  if (announce) broadcastData({ t: 'stream-stop' });
  renderTiles();
  renderStage();
  renderControls();
}

function attachRemoteMain() {
  if (!activeStream || isMine()) return;
  const entry = peers.get(activeStream.ownerId);
  const s = entry?.streams.get(activeStream.streamId);
  if (!s || main.srcObject === s) return;
  main.removeAttribute('src');
  main.srcObject = s;
  main.muted = roomMuted;
  main.play()
    .then(() => { needsTap = false; renderControls(); })
    .catch(() => {
      main.muted = true;
      roomMuted = true;
      renderControls();
      main.play()
        .then(() => { needsTap = false; log('Video started muted — tap the unmute button for sound.'); })
        .catch(() => { needsTap = true; log('Tap the video once to start playback.'); });
    });
}

async function startFileStream(file) {
  takeStageForMe();
  blobUrl = URL.createObjectURL(file);
  main.muted = false;
  main.src = blobUrl;
  await new Promise((resolve, reject) => {
    main.onloadedmetadata = resolve;
    main.onerror = () => reject(new Error('This file cannot be played in your browser.'));
  });
  main.onloadedmetadata = main.onerror = null;

  await main.play().catch(() => {});
  const capture = main.captureStream || main.mozCaptureStream;
  if (!capture) throw new Error('Streaming a video file needs Chrome, Edge or Firefox on a computer or Android.');
  const stream = capture.call(main);
  activeStream = {
    ownerId: selfId,
    ownerName: window.__TOGETHER_ME__?.name || 'You',
    kind: 'file',
    name: file.name,
    streamId: stream.id,
  };
  addStream('file', stream);
  announceStream();
  renderTiles();
  renderStage();
  renderControls();
  sendState();
}

async function startScreenShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('Screen sharing is not available in this browser. Phones usually cannot share their screen.');
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  takeStageForMe();
  activeStream = {
    ownerId: selfId,
    ownerName: window.__TOGETHER_ME__?.name || 'You',
    kind: 'screen',
    name: 'Screen share',
    streamId: stream.id,
  };
  addStream('screen', stream);
  announceStream();
  renderTiles();
  renderStage();
  renderControls();
}

// ---------- Local Media Tracks ----------

function addStream(name, stream) {
  localStreams.set(name, stream);
  if (name === 'mic') {
    for (const track of stream.getAudioTracks()) {
      track.enabled = !roomMuted;
    }
  }
  for (const track of stream.getTracks()) {
    for (const entry of peers.values()) {
      entry.pc.addTrack(track, stream);
    }
    if (name !== 'file') track.onended = () => stopLocal(name);
  }
  stream.onaddtrack = (e) => {
    for (const entry of peers.values()) {
      entry.pc.addTrack(e.track, stream);
    }
  };
  if (name === 'cam') renderSelfPip();
}

function removeStream(name) {
  const stream = localStreams.get(name);
  if (!stream) return;
  stream.onaddtrack = null;
  const tracks = stream.getTracks();
  tracks.forEach((t) => { t.onended = null; t.stop(); });
  localStreams.delete(name);
  for (const entry of peers.values()) {
    for (const sender of entry.pc.getSenders()) {
      if (sender.track && tracks.includes(sender.track)) {
        entry.pc.removeTrack(sender);
      }
    }
  }
  if (name === 'cam') {
    renderSelfPip();
    renderStage();
  }
}

function stopLocal(name) {
  if (name === 'screen' || name === 'file') {
    if (isMine() && activeStream.kind === name) stopMyStream();
  } else {
    removeStream(name);
  }
  renderSelfPip();
  renderTiles();
  renderStage();
  renderControls();
}

async function toggleDevice(name, constraints) {
  if (localStreams.has(name)) return stopLocal(name);
  addStream(name, await navigator.mediaDevices.getUserMedia(constraints));
  renderSelfPip();
  renderTiles();
  renderStage();
  renderControls();
}

// ---------- Joined Members Cards (Profile Photo + Name) & Pinning ----------

function getMemberVideoStream(memberId) {
  if (memberId === selfId) {
    const cam = localStreams.get('cam');
    if (cam && cam.getVideoTracks().length > 0) return cam;
    return null;
  }
  const entry = peers.get(memberId);
  if (!entry) return null;
  for (const [streamId, s] of entry.streams) {
    if (activeStream && activeStream.ownerId === memberId && activeStream.streamId === streamId) continue;
    if (s.getVideoTracks().length > 0) return s;
  }
  return null;
}

function getMemberAudioStream(memberId) {
  if (memberId === selfId) return null;
  const entry = peers.get(memberId);
  if (!entry) return null;
  for (const [streamId, s] of entry.streams) {
    if (activeStream && activeStream.ownerId === memberId && activeStream.streamId === streamId) continue;
    if (s.getAudioTracks().length > 0 && s.getVideoTracks().length === 0) return s;
  }
  return null;
}

function togglePinMember(memberId) {
  if (pinnedMemberId === memberId) {
    pinnedMemberId = null;
  } else {
    hiddenMemberIds.delete(memberId);
    if (memberId === selfId && selfCardHidden) {
      setSelfCardHidden(false);
    } else if (memberId !== selfId && otherCardsHidden) {
      setOtherCardsHidden(false);
    }
    pinnedMemberId = memberId;
  }
  renderSelfPip();
  renderTiles();
  renderStage();
}

function toggleHideMember(memberId) {
  if (memberId === selfId) {
    setSelfCardHidden(!selfCardHidden);
    return;
  }
  if (otherCardsHidden) {
    // Switching from "all others hidden" to showing just this member
    otherCardsHidden = false;
    localStorage.setItem(OTHERS_HIDDEN_KEY, '0');
    for (const m of members) {
      if (m.id !== selfId && m.id !== memberId) {
        hiddenMemberIds.add(m.id);
      }
    }
  } else if (hiddenMemberIds.has(memberId)) {
    hiddenMemberIds.delete(memberId);
  } else {
    hiddenMemberIds.add(memberId);
    if (pinnedMemberId === memberId) pinnedMemberId = null;
  }
  renderSelfPip();
  renderTiles();
  renderStage();
}

function renderTiles() {
  const otherMembers = members.filter((m) => m.id !== selfId);
  const baseMembers = otherMembers.length > 0 ? otherMembers : members;
  const displayMembers = otherCardsHidden
    ? []
    : baseMembers.filter((m) => !hiddenMemberIds.has(m.id));

  els.tiles.classList.toggle('profiles-hidden', otherCardsHidden || displayMembers.length === 0);

  const want = new Map();
  for (const m of displayMembers) {
    const isLocal = m.id === selfId;
    const videoStream = getMemberVideoStream(m.id);
    const audioStream = getMemberAudioStream(m.id);
    const mediaStream = videoStream || audioStream || null;
    want.set(m.id, { member: m, isLocal, videoStream, mediaStream });
  }

  for (const card of [...els.tiles.children]) {
    if (!want.has(card.dataset.memberId)) {
      const vid = card.querySelector('video');
      if (vid) vid.srcObject = null;
      card.remove();
    }
  }

  for (const [memberId, info] of want) {
    let card = [...els.tiles.children].find((c) => c.dataset.memberId === memberId);
    if (!card) {
      card = document.createElement('div');
      card.className = 'tile-card';
      card.dataset.memberId = memberId;

      const vid = document.createElement('video');
      vid.autoplay = true;
      vid.playsInline = true;
      if (info.isLocal) {
        vid.muted = true;
        vid.style.transform = 'scaleX(-1)';
      } else {
        vid.muted = roomMuted;
      }

      // Profile Photo + Name centered on the card
      const profileCenter = document.createElement('div');
      profileCenter.className = 'tile-profile-center';
      profileCenter.appendChild(makeAvatarEl(info.member.picture, info.member.name, '', 't-big-init'));

      const centerName = document.createElement('div');
      centerName.className = 'tile-center-name';
      centerName.textContent = info.isLocal ? `${info.member.name} (You)` : info.member.name;
      profileCenter.appendChild(centerName);

      if (info.member.isAdmin) {
        const roleTag = document.createElement('span');
        roleTag.className = 'tile-center-role';
        roleTag.textContent = 'Admin';
        profileCenter.appendChild(roleTag);
      }

      // Top-right actions (Pin + Hide Profile Card + Admin Remove)
      const actions = document.createElement('div');
      actions.className = 'tile-actions';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'tile-icon-btn pin-btn';
      pinBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z"/></svg>';
      pinBtn.onclick = (e) => {
        e.stopPropagation();
        togglePinMember(memberId);
      };
      actions.appendChild(pinBtn);

      if (!info.isLocal) {
        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        hideBtn.className = 'tile-icon-btn hide-card';
        hideBtn.title = `Hide ${info.member.name}'s profile card`;
        hideBtn.setAttribute('aria-label', hideBtn.title);
        hideBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46A11.804 11.804 0 0 0 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78 3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/></svg>';
        hideBtn.onclick = (e) => {
          e.stopPropagation();
          toggleHideMember(memberId);
        };
        actions.appendChild(hideBtn);
      }

      if (isAdmin && !info.isLocal) {
        const kickBtn = document.createElement('button');
        kickBtn.type = 'button';
        kickBtn.className = 'tile-icon-btn kick';
        kickBtn.title = `Remove ${info.member.name}`;
        kickBtn.setAttribute('aria-label', `Remove ${info.member.name}`);
        kickBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
        kickBtn.onclick = (e) => {
          e.stopPropagation();
          ws?.send(JSON.stringify({ type: 'kick-member', targetId: memberId }));
        };
        actions.appendChild(kickBtn);
      }

      // Bottom Name Pill (shown when camera video is active or in sidebar strip)
      const label = document.createElement('div');
      label.className = 'tile-label';
      label.appendChild(makeAvatarEl(info.member.picture, info.member.name, '', 't-init'));

      const span = document.createElement('span');
      span.textContent = info.isLocal ? `${info.member.name} (You)` : info.member.name;
      label.appendChild(span);

      card.appendChild(vid);
      card.appendChild(profileCenter);
      card.appendChild(actions);
      card.appendChild(label);
      els.tiles.appendChild(card);
    }

    const vid = card.querySelector('video');
    if (vid) {
      if (vid.srcObject !== info.mediaStream) {
        vid.srcObject = info.mediaStream;
      }
      vid.muted = true;
    }
    const hasVideo = !!info.videoStream;
    card.classList.toggle('no-video', !hasVideo);

    const isPinned = !activeStream && pinnedMemberId === memberId;
    card.classList.toggle('is-pinned', isPinned);
    const pinBtn = card.querySelector('.pin-btn');
    if (pinBtn) {
      pinBtn.title = isPinned ? `Unpin ${info.member.name}` : `Pin ${info.member.name} to screen`;
      pinBtn.setAttribute('aria-label', pinBtn.title);
    }
  }

  syncHiddenRemoteAudio();
  updateOtherCardsButtons();
  renderMembersList();
  updateGridLayout();
}

function updateOtherCardsButtons() {
  const otherCount = members.filter((m) => m.id !== selfId).length;
  const anyOtherHidden = otherCardsHidden || hiddenMemberIds.size > 0;
  const label = anyOtherHidden ? 'Show Other Profiles' : 'Hide Other Profiles';

  els.toggleOthersBtn.hidden = otherCount === 0;
  els.toggleOthersBtn.textContent = label;
  els.toggleOthersBtn.classList.toggle('is-on', !anyOtherHidden);

  els.panelToggleOthersBtn.hidden = otherCount === 0;
  els.panelToggleOthersBtn.textContent = label;

  if (otherCount > 0 && anyOtherHidden) {
    els.hiddenCardsPill.hidden = false;
    els.hiddenCardsPill.textContent = 'Show Other Profiles';
  } else {
    els.hiddenCardsPill.hidden = true;
  }
}

// ---------- All Room Members List (Including Admin/Host) Below Stream Screen ----------

function renderMembersList() {
  if (!els.membersList) return;
  els.membersBadgeCount.textContent = String(members.length);
  els.membersList.innerHTML = '';

  // Sort admin/host first, then current user, then remaining members
  const orderedMembers = [...members].sort((a, b) => {
    if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
    if ((a.id === selfId) !== (b.id === selfId)) return a.id === selfId ? -1 : 1;
    return 0;
  });

  for (const m of orderedMembers) {
    const isLocal = m.id === selfId;
    const isCardHidden = isLocal ? selfCardHidden : (otherCardsHidden || hiddenMemberIds.has(m.id));
    const isPinned = !activeStream && pinnedMemberId === m.id;
    const hasCam = !!getMemberVideoStream(m.id);

    const row = document.createElement('div');
    row.className = `member-row${isCardHidden ? ' is-hidden-card' : ''}`;

    const info = document.createElement('div');
    info.className = 'member-info';
    info.appendChild(makeAvatarEl(m.picture, m.name));

    const meta = document.createElement('div');
    meta.className = 'member-meta';

    const nameRow = document.createElement('div');
    nameRow.className = 'member-name-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'member-name';
    nameEl.textContent = m.name;
    nameRow.appendChild(nameEl);

    if (m.isAdmin) {
      const adminTag = document.createElement('span');
      adminTag.className = 'member-tag admin';
      adminTag.textContent = 'Admin / Host';
      nameRow.appendChild(adminTag);
    }
    if (isLocal) {
      const youTag = document.createElement('span');
      youTag.className = 'member-tag you';
      youTag.textContent = 'You';
      nameRow.appendChild(youTag);
    }

    const sub = document.createElement('span');
    sub.className = 'member-substatus';
    if (isPinned) sub.textContent = 'Pinned on screen';
    else if (isCardHidden) sub.textContent = 'Profile card hidden';
    else if (hasCam) sub.textContent = 'Camera on';
    else sub.textContent = 'In room';

    meta.appendChild(nameRow);
    meta.appendChild(sub);
    info.appendChild(meta);
    row.appendChild(info);

    const open = openMenuId === m.id;
    const dots = document.createElement('button');
    dots.type = 'button';
    dots.className = 'dots-btn';
    dots.textContent = '⋮';
    dots.setAttribute('aria-label', `Options for ${m.name}`);
    dots.setAttribute('aria-expanded', open);
    dots.onclick = () => { openMenuId = open ? null : m.id; animateMenu = !open; renderMembersList(); };
    row.appendChild(dots);

    if (open) {
      const menu = document.createElement('div');
      menu.className = `member-menu${animateMenu ? ' enter' : ''}`;
      animateMenu = false;
      const item = (text, onClick, cls = '') => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `menu-item ${cls}`;
        b.textContent = text;
        b.onclick = onClick;
        menu.appendChild(b);
        return b;
      };
      item(isPinned ? 'Unpin from screen' : 'Pin to screen', () => togglePinMember(m.id));
      item(isCardHidden ? 'Show card' : 'Hide card', () => toggleHideMember(m.id));
      if (isAdmin && !isLocal && !m.isAdmin) {
        for (const [key, label] of Object.entries(PERM_LABELS)) {
          const on = m.perms?.[key] !== false;
          item(label, () => ws?.send(JSON.stringify({ type: 'member-perm', targetId: m.id, key, value: !on })), 'toggle')
            .setAttribute('aria-pressed', on);
        }
      }
      if (isAdmin && !isLocal) item('Remove from room', () => ws?.send(JSON.stringify({ type: 'kick-member', targetId: m.id })), 'kick');
      row.appendChild(menu);
    }

    els.membersList.appendChild(row);
  }
}

function renderStage() {
  const hasJob = !!activeStream;
  const sharingScreen = isMine() && activeStream.kind === 'screen';
  const pinnedMember = (!hasJob && pinnedMemberId) ? members.find((m) => m.id === pinnedMemberId) : null;

  const isMeetMode = !hasJob && !pinnedMember;
  stage.classList.toggle('meet-mode', isMeetMode);

  main.hidden = !hasJob || sharingScreen;
  els.sharing.hidden = !sharingScreen;

  if (pinnedMember) {
    els.pinStage.hidden = false;
    const isLocal = pinnedMember.id === selfId;
    const vidStream = getMemberVideoStream(pinnedMember.id);
    if (vidStream) {
      els.pinVideo.hidden = false;
      els.pinAvatarWrap.hidden = true;
      els.pinVideo.muted = true;
      els.pinVideo.classList.toggle('mirror', isLocal);
      if (els.pinVideo.srcObject !== vidStream) {
        els.pinVideo.srcObject = vidStream;
      }
      els.pinVideo.play().catch(() => {});
    } else {
      els.pinVideo.hidden = true;
      els.pinVideo.srcObject = null;
      els.pinAvatarWrap.hidden = false;
      els.pinAvatarWrap.innerHTML = '';
      els.pinAvatarWrap.appendChild(makeAvatarEl(pinnedMember.picture, pinnedMember.name, '', 'pin-init'));
      const nameEl = document.createElement('div');
      nameEl.className = 'pin-avatar-name';
      nameEl.textContent = isLocal ? `${pinnedMember.name} (You)` : pinnedMember.name;
      els.pinAvatarWrap.appendChild(nameEl);
    }
  } else {
    els.pinStage.hidden = true;
    els.pinVideo.hidden = true;
    els.pinVideo.srcObject = null;
    els.pinAvatarWrap.hidden = true;
  }

  if (hasJob) {
    els.chip.hidden = false;
    els.chip.textContent = isMine()
      ? `You are streaming: ${activeStream.name}`
      : (activeStream.kind === 'screen'
        ? `${activeStream.ownerName} is sharing their screen`
        : `${activeStream.ownerName} is streaming: ${activeStream.name}`);
  } else if (pinnedMember) {
    els.chip.hidden = false;
    els.chip.textContent = `Pinned: ${pinnedMember.id === selfId ? `${pinnedMember.name} (You)` : pinnedMember.name}`;
  } else {
    els.chip.hidden = true;
  }

  updateGridLayout();
  wake();
}

let lastPaused = null;
function renderControls() {
  const file = activeStream?.kind === 'file';
  $('bar').hidden = !file;
  stage.classList.toggle('has-player', file);
  for (const b of [els.back, els.toggle, els.fwd]) b.disabled = !file;
  els.seek.disabled = !file || !can('control');
  for (const b of [els.back, els.toggle, els.fwd]) b.disabled = !file || !can('control');
  $('quality').hidden = isMyFile();
  const paused = file ? !!currentPaused() : null;
  if (file && lastPaused !== null && paused !== lastPaused) flash(paused ? '❚❚' : '▶');
  lastPaused = paused;
  $('flipBtn').hidden = !localStreams.has('cam');
  els.mic.hidden = !can('mic'); els.cam.hidden = !can('cam');
  els.screen.hidden = !can('screen'); els.fileBtn.hidden = !can('stream');
  els.toggle.classList.toggle('flip', file && !currentPaused());

  // Mute / unmute button is always active for all room members
  els.vol.disabled = false;
  els.vol.classList.toggle('flip', roomMuted);
  els.vol.title = roomMuted ? 'Unmute all audio (M)' : 'Mute all audio (M)';

  els.mic.classList.toggle('active', localStreams.has('mic') && !roomMuted);
  els.cam.classList.toggle('active', localStreams.has('cam'));
  els.screen.classList.toggle('active', isMine() && activeStream.kind === 'screen');
  els.fileBtn.classList.toggle('active', isMyFile());
  renderTime();
}

function renderTime() {
  const pos = currentPos(), dur = currentDur();
  els.time.textContent = activeStream?.kind === 'file' ? `${fmt(pos)} / ${fmt(dur)}` : (activeStream ? 'Live' : '');
  if (!scrubbing) {
    const v = dur ? clamp((pos / dur) * 1000, 0, 1000) : 0;
    els.seek.value = v;
    els.seek.style.setProperty('--pct', `${v / 10}%`);
  }
}
setInterval(renderTime, 250);

// ---------- Fullscreen / Maximize ----------

const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;

function renderFs() {
  els.fs.classList.toggle('flip', !!fsElement() || stage.classList.contains('maximized'));
  updateGridLayout();
}

function toggleFullscreen() {
  if (stage.classList.contains('maximized')) { stage.classList.remove('maximized'); return renderFs(); }
  if (fsElement()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
  screen.orientation?.lock && setTimeout(() => screen.orientation.lock('landscape').catch(() => {}), 300);
  const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (!request) { stage.classList.add('maximized'); return renderFs(); }
  const p = request.call(stage);
  if (p && p.catch) p.catch(() => { stage.classList.add('maximized'); renderFs(); });
}
document.addEventListener('fullscreenchange', renderFs);
document.addEventListener('webkitfullscreenchange', renderFs);

// ---------- Auto-hide Controls ----------

let idleTimer = null;
function wake() {
  stage.classList.remove('idle');
  clearTimeout(idleTimer);
  if (activeStream) idleTimer = setTimeout(() => stage.classList.add('idle'), 3000);
}
for (const ev of ['mousemove', 'pointerdown', 'touchstart']) stage.addEventListener(ev, wake);

// ---------- Features Drawer ----------

const features = $('features');
const featuresArrow = $('featuresArrow');
function setFeatures(open) {
  features.classList.toggle('open', open);
  featuresArrow.setAttribute('aria-expanded', open);
  featuresArrow.setAttribute('aria-label', open ? 'Hide features' : 'Show features');
  wake();
}
let swipeX = null, swiped = false;
featuresArrow.addEventListener('pointerdown', (e) => {
  swipeX = e.clientX; swiped = false;
  featuresArrow.setPointerCapture(e.pointerId);
});
featuresArrow.addEventListener('pointerup', (e) => {
  const dx = e.clientX - swipeX;
  if (Math.abs(dx) > 20) { swiped = true; setFeatures(dx < 0); }
});
featuresArrow.addEventListener('click', () => {
  if (!swiped) setFeatures(!features.classList.contains('open'));
  swiped = false;
});
document.addEventListener('pointerdown', (e) => { if (!features.contains(e.target)) setFeatures(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setFeatures(false); });

// ---------- Wire up Events ----------

function guard(fn) {
  return async (...args) => {
    try { await fn(...args); }
    catch (err) { log(err.message); if (!activeStream) resetMain(); }
  };
}

els.createRoomBtn.onclick = createRoom;
els.createCodeInput.onkeydown = (e) => { if (e.key === 'Enter') createRoom(); };

els.joinRoomBtn.onclick = () => requestJoinRoom();
els.joinInput.onkeydown = (e) => { if (e.key === 'Enter') requestJoinRoom(); };
els.cancelRequestBtn.onclick = cancelJoinRequest;
els.leaveRoomBtn.onclick = leaveRoom;

function toggleOtherProfilesVisibility() {
  const anyOtherHidden = otherCardsHidden || hiddenMemberIds.size > 0;
  setOtherCardsHidden(!anyOtherHidden);
}
els.toggleOthersBtn.onclick = toggleOtherProfilesVisibility;
els.panelToggleOthersBtn.onclick = (e) => {
  e.stopPropagation();
  toggleOtherProfilesVisibility();
};
els.hiddenCardsPill.onclick = () => setOtherCardsHidden(false);

els.toggleSelfCardBtn.onclick = () => setSelfCardHidden(!selfCardHidden);
els.hideSelfBtn.onclick = () => setSelfCardHidden(true);
els.showSelfPill.onclick = () => setSelfCardHidden(false);
els.pinSelfBtn.onclick = () => { if (selfId) togglePinMember(selfId); };

function toggleMembersPanel() {
  const collapsed = els.membersPanel.classList.toggle('is-collapsed');
  els.membersHeader.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}
els.membersHeader.onclick = (e) => {
  if (e.target.closest('button')) return;
  toggleMembersPanel();
};
els.membersHeader.onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleMembersPanel();
  }
};

els.unpinTopBtn.onclick = () => {
  pinnedMemberId = null;
  renderSelfPip();
  renderTiles();
  renderStage();
};

els.copyCodeBtn.onclick = async () => {
  if (!currentRoomCode) return;
  try {
    await navigator.clipboard.writeText(currentRoomCode);
    log(`Copied room code: ${currentRoomCode}`);
  } catch {
    log(`Room code: ${currentRoomCode}`);
  }
};

els.copyLinkBtn.onclick = async () => {
  if (!currentRoomCode) return;
  const inviteUrl = `${location.origin}/?room=${encodeURIComponent(currentRoomCode)}`;
  try {
    await navigator.clipboard.writeText(inviteUrl);
    log('Invite link copied to clipboard!');
  } catch {
    log(`Invite link: ${inviteUrl}`);
  }
};

els.toggle.onclick = () => command('toggle');
els.back.onclick = () => command('seek-rel', -10);
els.fwd.onclick = () => command('seek-rel', 10);
els.vol.onclick = () => {
  roomMuted = !roomMuted;
  applyAudioMuteState();
  log(roomMuted ? 'Room audio and microphone muted.' : 'Room audio and microphone unmuted.');
};
els.fs.onclick = toggleFullscreen;
els.stopShare.onclick = () => stopMyStream();

els.seek.addEventListener('input', () => {
  scrubbing = true;
  els.seek.style.setProperty('--pct', `${els.seek.value / 10}%`);
});
els.seek.addEventListener('change', () => {
  command('seek-abs', (els.seek.value / 1000) * currentDur());
  setTimeout(() => { scrubbing = false; }, 150);
});

els.mic.onclick = guard(() => toggleDevice('mic', { audio: { echoCancellation: true, noiseSuppression: true } }));
els.cam.onclick = guard(() => toggleDevice('cam', { video: true }));
els.screen.onclick = guard(() => (isMine() && activeStream.kind === 'screen') ? stopMyStream() : startScreenShare());
els.fileBtn.onclick = () => { if (isMyFile()) stopMyStream(); else els.file.click(); };
els.file.onchange = guard(async () => {
  const f = els.file.files[0];
  els.file.value = '';
  if (f) await startFileStream(f);
});

let clickTimer = null, holdTimer = null, held = false, lastTap = 0;
function endHold() {
  clearTimeout(holdTimer);
  if (!$('speed').hidden) { command('rate', 1); $('speed').hidden = true; }
}
main.addEventListener('pointerdown', () => {
  held = false;
  if (activeStream?.kind !== 'file' || !can('control') || currentPaused()) return;
  holdTimer = setTimeout(() => { held = true; command('rate', 2); $('speed').hidden = false; }, 450);
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) main.addEventListener(ev, endHold);
main.addEventListener('contextmenu', (e) => e.preventDefault());
main.addEventListener('click', (e) => {
  if (needsTap) { main.play().then(() => { needsTap = false; }).catch(() => {}); return; }
  if (held) return;
  clearTimeout(clickTimer);
  if (e.timeStamp - lastTap < 300) {
    const r = main.getBoundingClientRect();
    lastTap = 0;
    const turned = stage.classList.contains('rotated');
    const x = turned ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
    if (x > 0.33 && x < 0.67) return toggleFullscreen();
    return command('seek-rel', x < 0.5 ? -10 : 10);
  }
  lastTap = e.timeStamp;
  clickTimer = setTimeout(() => command('toggle'), 300);
});

// ---------- Volume, quality, buffering ----------
const BUFFER_MS = 300; // small cushion, little delay
$('volume').oninput = (e) => { main.volume = Number(e.target.value); };
function sendQuality() {
  if (activeStream?.kind === 'file' && !isMyFile()) sendToPeer(activeStream.ownerId, { t: 'quality', h: Number($('quality').value) });
}
$('quality').onchange = sendQuality;
function setPeerQuality(peerId, h) {
  const tracks = localStreams.get('file')?.getTracks() || [];
  for (const sender of peers.get(peerId)?.pc.getSenders() || []) {
    if (!tracks.includes(sender.track)) continue;
    const p = sender.getParameters();
    if (!p.encodings?.length) continue;
    if (sender.track.kind === 'video') p.encodings[0].scaleResolutionDownBy = h && main.videoHeight > h ? main.videoHeight / h : 1;
    const rate = { 2160: 16e6, 1080: 5e6, 720: 2.5e6, 480: 1.2e6, 360: 7e5 }[h];
    if (sender.track.kind !== 'video') { sender.setParameters(p).catch(() => {}); continue; }
    if (rate) p.encodings[0].maxBitrate = rate; else delete p.encodings[0].maxBitrate;
    sender.setParameters(p).catch(() => {});
  }
}
main.addEventListener('playing', () => {
  if (activeStream?.kind !== 'file' || isMyFile()) return;
  const ids = main.srcObject?.getTracks().map((t) => t.id) || [];
  for (const r of peers.get(activeStream.ownerId)?.pc.getReceivers() || []) {
    if (!ids.includes(r.track.id)) continue;
    if ('jitterBufferTarget' in r) r.jitterBufferTarget = BUFFER_MS;
    else r.playoutDelayHint = BUFFER_MS / 1000;
  }
  sendQuality();
});

// ---------- Rotate ----------
$('rotateBtn').onclick = async () => {
  if (stage.classList.contains('rotated')) return stage.classList.remove('rotated');
  const next = screen.orientation?.type.startsWith('landscape') ? 'portrait' : 'landscape';
  try {
    if (!document.fullscreenElement) await stage.requestFullscreen();
    await screen.orientation.lock(next);
  } catch {
    stage.classList.add('rotated'); // browsers that can't lock: turn the player itself
  }
};
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) stage.classList.remove('rotated'); });

// ---------- Animations ----------
function flash(text) {
  const el = $('flash');
  el.textContent = text;
  el.classList.remove('go');
  void el.offsetWidth;
  el.classList.add('go');
}
for (const ev of ['loadstart', 'waiting']) main.addEventListener(ev, () => { $('loader').hidden = false; });
for (const ev of ['playing', 'canplay', 'emptied']) main.addEventListener(ev, () => { $('loader').hidden = true; });

// ---------- Room permissions ----------
let openMenuId = null, animateMenu = false;
let roomSettings = {};
const PERM_LABELS = { control: 'Pause / seek / speed', stream: 'Start or change stream', screen: 'Screen share', mic: 'Mic', cam: 'Camera' };
function can(k) { return isAdmin || roomSettings[k] !== false; }
function fillPerms(box, s) {
  const perms = box.id === 'createPerms';
  box.innerHTML = `<label>Max members (0 = no limit)<input type="number" data-k="max" min="0" placeholder="0 = unlimited" value="${Number(s.max) || 0}"></label>` +
    Object.entries(perms ? PERM_LABELS : {}).map(([k, t]) => `<label>${t}<input type="checkbox" data-k="${k}" ${s[k] !== false ? 'checked' : ''}></label>`).join('');
}
function readPerms(box) {
  return Object.fromEntries([...box.querySelectorAll('input')].map((i) => [i.dataset.k, i.type === 'checkbox' ? i.checked : Number(i.value)]));
}
function applySettings(s) {
  roomSettings = { max: s?.max, ...members.find((m) => m.id === selfId)?.perms };
  for (const k of ['mic', 'cam']) if (!can(k) && localStreams.has(k)) toggleDevice(k);
  if (isMine() && !can(activeStream.kind === 'screen' ? 'screen' : 'stream')) stopMyStream();
  renderControls();
}
fillPerms($('createPerms'), {});
$('profilesBtn').onclick = () => {
  const hide = !(selfCardHidden && otherCardsHidden);
  setSelfCardHidden(hide);
  setOtherCardsHidden(hide);
  $('profilesBtn').classList.toggle('flip', hide);
};
$('profilesBtn').classList.toggle('flip', selfCardHidden && otherCardsHidden);

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.target.closest('button') && (e.key === ' ' || e.key === 'Enter')) return;
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); command('toggle'); }
  else if (k === 'arrowleft' || k === 'j') command('seek-rel', -10);
  else if (k === 'arrowright' || k === 'l') command('seek-rel', 10);
  else if (k === 'f') toggleFullscreen();
  else if (k === 'm') els.vol.click();
  else if (k === 'escape' && stage.classList.contains('maximized')) toggleFullscreen();
  wake();
});

// Boot: automatically resume active meeting session on page refresh, or pre-fill ?room=CODE
(async () => {
  const params = new URLSearchParams(location.search);
  const linkRoom = extractRoomCode(params.get('room') || params.get('code') || '');
  if (linkRoom) {
    els.joinInput.value = linkRoom;
  }

  try {
    const sock = await ensureSocket();
    sock.send(JSON.stringify({ type: 'resume-session' }));
  } catch {
    if (linkRoom) {
      log(`Invite link detected for room ${linkRoom}. Click "Request to Join" to ask the admin.`);
    }
  }
})();

window.addEventListener('together:me', () => {
  renderSelfPip();
  renderTiles();
});

setShareEnabled(false);
renderSelfPip();
renderStage();
renderControls();
renderFs();

// Phones block autoplay: start any silent member audio on the next tap
document.addEventListener('pointerdown', () => {
  for (const el of remoteAudioContainer.children) if (el.paused) el.play().catch(() => {});
});

// ---------- Feedback ----------
$('feedbackSend').onclick = async () => {
  const note = $('feedbackNote'), btn = $('feedbackSend');
  const rating = document.querySelector('input[name=rating]:checked')?.value;
  const message = $('feedbackText').value.trim();
  if (!rating) { note.textContent = 'Please choose how satisfied you are.'; return; }
  btn.disabled = true;
  note.textContent = 'Sending…';
  try {
    const res = await fetch('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating, message }) });
    if (!res.ok) throw new Error((await res.text()) || 'Could not send');
    note.textContent = 'Thank you! Your feedback was sent.';
    $('feedbackText').value = '';
  } catch (err) {
    note.textContent = `Not sent: ${err.message}`;
  }
  btn.disabled = false;
};

// ---------- Switch front / back camera ----------
$('flipBtn').onclick = async () => {
  const stream = localStreams.get('cam');
  const old = stream?.getVideoTracks()[0];
  if (!old) return;
  const btn = $('flipBtn');
  btn.disabled = true;
  const was = old.getSettings().facingMode || 'user';
  const open = async (facingMode) => (await navigator.mediaDevices.getUserMedia({ video: { facingMode } })).getVideoTracks()[0];
  old.onended = null;
  old.stop(); // many phones cannot open both cameras at once
  let track;
  try {
    track = await open({ exact: was === 'user' ? 'environment' : 'user' });
  } catch {
    log('This device has no second camera.');
    track = await open(was).catch(() => null);
  }
  if (!track || localStreams.get('cam') !== stream) {
    track?.stop();
    if (localStreams.get('cam') === stream) stopLocal('cam');
  } else {
    for (const { pc } of peers.values()) {
      for (const s of pc.getSenders()) if (s.track === old) await s.replaceTrack(track).catch(() => {});
    }
    stream.removeTrack(old);
    stream.addTrack(track);
    track.onended = () => stopLocal('cam');
    for (const v of document.querySelectorAll('video')) if (v.srcObject === stream) v.srcObject = stream;
  }
  btn.disabled = false;
};

// Open the menu on the first visit so people can find it
try {
  if (!localStorage.getItem('menuSeen')) {
    new MutationObserver((_, o) => {
      if ($('workspace').hidden) return;
      o.disconnect();
      setFeatures(true);
      localStorage.setItem('menuSeen', '1');
    }).observe($('workspace'), { attributes: true });
  }
} catch { /* storage blocked */ }

// ---------- People sheet ----------
$('peopleBtn').onclick = () => $('membersPanel').classList.toggle('sheet');
document.addEventListener('pointerdown', (e) => {
  if (!$('membersPanel').contains(e.target) && !$('peopleBtn').contains(e.target)) $('membersPanel').classList.remove('sheet');
});
