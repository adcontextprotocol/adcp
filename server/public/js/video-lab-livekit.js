/*
 * LiveKit mode for /video/lab (experimental, AAO admins only).
 *
 * The Daily/Tavus mode in video-lab.html stays the default. This module only
 * reveals its mode switch when GET /api/addie/video/lab/livekit/status says
 * the caller may use it, and it loads the LiveKit client SDK (pinned, with
 * SRI) only when a LiveKit call actually starts.
 */
(function () {
  'use strict';

  var API = '/api/addie/video/lab/livekit';
  var SDK_URL = 'https://cdn.jsdelivr.net/npm/livekit-client@2.25.0/dist/livekit-client.umd.js';
  var SDK_INTEGRITY = 'sha384-eouj+XYEvNyK57uIXG6Mm8ezzAFObb0/f4uMNWsZdQT2cghns/Mvq7QWCnzv6T/B';
  var AVATAR_IDENTITY = 'addie-avatar';
  var INTERRUPT_RPC = 'addie.interrupt';
  var JOIN_TIMEOUT_MS = 30000;

  var ui = null;
  var available = false;
  // The Tavus guest (event) session, offered to admins when the server says so.
  var tavusGuestAvailable = false;
  var room = null;
  var conversationId = null;
  var egressId = null;
  var muted = false;
  var camOn = false;
  var sdkPromise = null;
  var joinTimer = null;

  function byId(id) { return document.getElementById(id); }

  function selectedMode() {
    var radio = byId('mode-livekit');
    return available && radio && radio.checked ? 'livekit' : 'tavus';
  }

  function applyModeLabels() {
    var livekit = selectedMode() === 'livekit';
    var title = byId('lab-title');
    if (title) title.textContent = livekit ? 'Video chat with Addie · LiveKit pipeline' : 'Video chat with Addie · Daily SDK';
    var hint = byId('prejoin-hint');
    if (hint && !byId('join-btn').disabled) {
      hint.textContent = livekit
        ? 'Devices look good. Click "Start call with Addie" to create a LiveKit room and dispatch the Addie voice agent.'
        : 'Devices look good. Click "Start call with Addie" to provision the Tavus session and join.';
    }
    var greenscreen = byId('opt-greenscreen');
    if (greenscreen) greenscreen.disabled = livekit;
    var guestRow = byId('lk-guest-row');
    if (guestRow) guestRow.hidden = !livekit;
    var tavusGuestRow = byId('tavus-guest-row');
    if (tavusGuestRow) tavusGuestRow.hidden = livekit || !tavusGuestAvailable;
    var guestOn = livekit ? guestSelected() : tavusGuestSelected();
    var briefingRow = byId('guest-briefing-row');
    if (briefingRow) briefingRow.hidden = !guestOn;
    if (hint && guestOn && !byId('join-btn').disabled) {
      hint.textContent += ' Guest session: every turn runs knowledge-only as the public event guest.';
    }
  }

  /** The Tavus-mode guest toggle; on by default for admins it is offered to. */
  function tavusGuestSelected() {
    var box = byId('tavus-guest-session');
    return tavusGuestAvailable && selectedMode() === 'tavus' && !!(box && box.checked);
  }

  /** The optional host briefing, trimmed; undefined when empty. Sent only with a guest session. */
  function guestBriefing() {
    var box = byId('guest-briefing');
    var text = box ? String(box.value || '').trim() : '';
    return text ? text : undefined;
  }

  function updateBriefingCount() {
    var box = byId('guest-briefing');
    var count = byId('guest-briefing-count');
    if (box && count) count.textContent = String(String(box.value || '').length);
  }

  /** Show the guest indicator only for a server-confirmed event session. */
  function setGuestPill(confirmed) {
    var pill = byId('lk-guest-pill');
    if (pill) pill.hidden = !confirmed;
  }

  /** The guest (event) toggle; on by default for admins. */
  function guestSelected() {
    var box = byId('lk-guest-session');
    return !!(box && box.checked);
  }

  function loadSdk() {
    if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = SDK_URL;
      script.integrity = SDK_INTEGRITY;
      script.crossOrigin = 'anonymous';
      script.onload = function () {
        if (window.LivekitClient) resolve(window.LivekitClient);
        else reject(new Error('LiveKit client SDK did not initialize'));
      };
      script.onerror = function () {
        sdkPromise = null;
        reject(new Error('Could not load the LiveKit client SDK'));
      };
      document.head.appendChild(script);
    });
    return sdkPromise;
  }

  function postJson(path, body) {
    return fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function isAddie(participant) {
    // The Tavus avatar publishes audio+video on behalf of the agent.
    return participant && (participant.identity === AVATAR_IDENTITY || participant.kind === 4 || participant.isAgent === true);
  }

  function agentIdentity() {
    if (!room) return null;
    var found = null;
    room.remoteParticipants.forEach(function (p) {
      if (!found && p.identity !== AVATAR_IDENTITY && isAddie(p)) found = p.identity;
    });
    return found;
  }

  function attachTrack(track, participant) {
    if (!isAddie(participant)) return;
    if (joinTimer) { clearTimeout(joinTimer); joinTimer = null; }
    if (track.kind === 'video') {
      track.attach(byId('addie-video'));
      byId('stage-empty').style.display = 'none';
      if (ui.startResolutionPolling && track.mediaStreamTrack) ui.startResolutionPolling(track.mediaStreamTrack);
    } else if (track.kind === 'audio') {
      track.attach(byId('addie-audio'));
    }
    ui.log('recv', 'track subscribed: ' + track.kind + ' from ' + participant.identity);
  }

  function wireRoom(sdk) {
    var E = sdk.RoomEvent;
    room.on(E.TrackSubscribed, function (track, _pub, participant) { attachTrack(track, participant); });
    room.on(E.TrackUnsubscribed, function (track) { track.detach(); });
    room.on(E.ParticipantConnected, function (p) { ui.log('recv', 'participant joined: ' + p.identity); });
    room.on(E.ParticipantDisconnected, function (p) {
      ui.log('recv', 'participant left: ' + p.identity);
      if (p.identity === AVATAR_IDENTITY) {
        byId('stage-empty').style.display = 'flex';
        byId('stage-empty').textContent = 'Addie left the call.';
      }
    });
    room.on(E.ActiveSpeakersChanged, function (speakers) {
      var speaking = speakers.some(function (s) { return isAddie(s); });
      byId('speaking-pill').classList.toggle('active', speaking);
    });
    room.on(E.ConnectionQualityChanged, function (quality, participant) {
      if (!participant || !participant.isLocal) return;
      var dot = byId('quality-dot');
      dot.classList.remove('warn', 'bad');
      if (quality === 'poor') dot.classList.add('warn');
      if (quality === 'lost') dot.classList.add('bad');
      byId('quality-label').textContent = 'Network: ' + quality;
    });
    room.on(E.Disconnected, function (reason) { ui.log('recv', 'disconnected', { reason: reason }); });
  }

  function start(input) {
    var settings = input.settings;
    var guest = guestSelected();
    // Guest sessions take the server's 15-minute event default.
    var path = guest ? '/event-session' : '/session';
    var body = guest ? {
      label: 'Addie lab guest session',
      greeting: settings.greeting || undefined,
      extraContext: settings.extraContext || undefined,
      briefing: guestBriefing(),
    } : {
      greeting: settings.greeting || undefined,
      extraContext: settings.extraContext || undefined,
      maxDurationSec: settings.durationMin ? settings.durationMin * 60 : undefined,
      language: settings.language || undefined,
      disableFillers: settings.disableFillers || undefined,
    };
    var sdk;
    // Load the SDK before creating anything server-side, and record the
    // session id the moment it exists, so every failure below can call /end.
    return loadSdk().then(function (loaded) {
      sdk = loaded;
      ui.log('info', 'POST ' + API + path);
      return postJson(path, body);
    }).then(function (session) {
      conversationId = session.conversation_id;
      // Trust only the server's answer for the indicator.
      setGuestPill(session.mode === 'event');
      ui.log('info', 'livekit ' + (session.mode === 'event' ? 'guest ' : '') + 'session created: ' + conversationId + ' thread=' + session.thread_id);
      ui.onCallStarted();
      room = new sdk.Room({
        adaptiveStream: true,
        dynacast: true,
        audioCaptureDefaults: {
          deviceId: input.micId || undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        videoCaptureDefaults: { deviceId: input.camId || undefined },
      });
      wireRoom(sdk);
      return room.connect(session.server_url, session.participant_token).then(function () {
        ui.log('info', 'joined LiveKit room');
        byId('livekit-stream-panel').hidden = false;
        // Addie does not watch video on this pipeline, so the camera starts off.
        byId('mute-btn').textContent = '🎤 Mute';
        byId('cam-btn').textContent = '📷 Camera on';
        // A missing or unregistered worker would otherwise leave the user
        // waiting forever while the room and capability stay live.
        joinTimer = setTimeout(function () {
          joinTimer = null;
          if (!room) return;
          ui.showError('Addie did not join within 30 seconds. The session was ended; try again or check the voice worker.');
          ui.log('error', 'join timeout: no Addie tracks after ' + (JOIN_TIMEOUT_MS / 1000) + 's');
          leave();
        }, JOIN_TIMEOUT_MS);
        return room.localParticipant.setMicrophoneEnabled(true);
      }).then(function () {
        if (input.spkId && room.switchActiveDevice) {
          return room.switchActiveDevice('audiooutput', input.spkId).catch(function (e) {
            ui.log('error', 'switchActiveDevice(audiooutput) failed: ' + e.message);
          });
        }
      });
    }).catch(function (err) {
      ui.showError('Could not start the LiveKit session: ' + err.message);
      ui.log('error', 'livekit start failed: ' + err.message);
      if (conversationId) endSession(conversationId).catch(function () {});
      teardownRoom();
      ui.onCallEnded('Could not start the call. Click "Test camera & mic" to try again.');
    });
  }

  function teardownRoom() {
    if (joinTimer) { clearTimeout(joinTimer); joinTimer = null; }
    if (room) {
      try { room.disconnect(); } catch (_) { /* already closed */ }
    }
    room = null;
    conversationId = null;
    egressId = null;
    muted = false;
    camOn = false;
    var panel = byId('livekit-stream-panel');
    if (panel) panel.hidden = true;
    setGuestPill(false);
  }

  function endSession(id) {
    ui.log('emit', 'POST ' + API + '/session/' + id + '/end');
    return postJson('/session/' + encodeURIComponent(id) + '/end');
  }

  function leave() {
    var id = conversationId;
    if (egressId) stopStream().catch(function () {});
    if (id) endSession(id).catch(function (err) { ui.log('error', 'end-session call failed: ' + err.message); });
    teardownRoom();
    ui.onCallEnded('Call ended. Click "Test camera & mic" again to start a new session.');
    return Promise.resolve();
  }

  function toggleMute() {
    if (!room) return;
    muted = !muted;
    room.localParticipant.setMicrophoneEnabled(!muted);
    byId('mute-btn').textContent = muted ? '🔇 Unmute' : '🎤 Mute';
    ui.log('emit', 'setMicrophoneEnabled(' + !muted + ')');
  }

  function toggleCam() {
    if (!room) return;
    camOn = !camOn;
    room.localParticipant.setCameraEnabled(camOn);
    byId('cam-btn').textContent = camOn ? '📹 Camera off' : '📷 Camera on';
    ui.log('emit', 'setCameraEnabled(' + camOn + ')');
  }

  function interrupt() {
    var identity = agentIdentity();
    if (!room || !identity) return;
    room.localParticipant.performRpc({ destinationIdentity: identity, method: INTERRUPT_RPC, payload: '' })
      .then(function (r) { ui.log('emit', 'rpc ' + INTERRUPT_RPC + ': ' + r); })
      .catch(function (e) { ui.log('error', 'interrupt rpc failed: ' + e.message); });
  }

  function startStream() {
    if (!conversationId) return Promise.resolve();
    var body = {
      conversation_id: conversationId,
      stream_url: byId('lk-rtmp-url').value.trim() || undefined,
      stream_key: byId('lk-stream-key').value.trim() || undefined,
      layout: byId('lk-stream-layout').value,
    };
    ui.log('emit', 'POST ' + API + '/egress (layout: ' + body.layout + ')');
    return postJson('/egress', body).then(function (data) {
      egressId = data.egress_id;
      byId('lk-stream-status').textContent = 'Streaming (' + data.status + ')';
      byId('lk-stream-key').value = '';
    }).catch(function (err) {
      byId('lk-stream-status').textContent = 'Stream failed: ' + err.message;
    });
  }

  function stopStream() {
    if (!egressId) return Promise.resolve();
    var id = egressId;
    return postJson('/egress/' + encodeURIComponent(id) + '/stop', { conversation_id: conversationId }).then(function (data) {
      egressId = null;
      byId('lk-stream-status').textContent = 'Stopped (' + data.status + ')';
    }).catch(function (err) {
      byId('lk-stream-status').textContent = 'Stop failed: ' + err.message;
    });
  }

  function init(hooks) {
    ui = hooks;
    var tavus = byId('mode-tavus');
    var livekit = byId('mode-livekit');
    [tavus, livekit, byId('lk-guest-session'), byId('tavus-guest-session')].forEach(function (el) { if (el) el.addEventListener('change', applyModeLabels); });
    // The device test writes Tavus-specific copy into the hint; keep it
    // accurate while the LiveKit mode is selected.
    var hint = byId('prejoin-hint');
    if (hint && window.MutationObserver) {
      new window.MutationObserver(function () {
        if (selectedMode() === 'livekit' && /Tavus session/.test(hint.textContent)) applyModeLabels();
      }).observe(hint, { childList: true, characterData: true, subtree: true });
    }
    var briefingBox = byId('guest-briefing');
    if (briefingBox) briefingBox.addEventListener('input', updateBriefingCount);
    var startBtn = byId('lk-stream-start');
    if (startBtn) startBtn.addEventListener('click', startStream);
    var stopBtn = byId('lk-stream-stop');
    if (stopBtn) stopBtn.addEventListener('click', stopStream);
    return fetch(API + '/status', { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : { available: false }; })
      .catch(function () { return { available: false }; })
      .then(function (status) {
        available = status && status.available === true;
        tavusGuestAvailable = !!status && status.tavus_event_session === true;
        var fieldset = byId('lab-mode');
        if (fieldset) fieldset.hidden = !(available || tavusGuestAvailable);
        // Without LiveKit the admin still gets the Tavus guest toggle, but no LiveKit choice.
        var livekitLabel = byId('mode-livekit-label');
        if (livekitLabel) livekitLabel.hidden = !available;
        applyModeLabels();
        return available;
      });
  }

  window.AddieLiveKitLab = {
    init: init,
    /** True only while the LiveKit mode is offered and selected. */
    isSelected: function () { return selectedMode() === 'livekit'; },
    /** True when the admin chose a Tavus guest (event) session. */
    tavusGuestSelected: tavusGuestSelected,
    /** The optional host briefing for a guest session (Tavus or LiveKit). */
    guestBriefing: guestBriefing,
    /** Show or hide the shared guest indicator from a server-confirmed answer. */
    setGuestPill: setGuestPill,
    /** True while a LiveKit call is connected. */
    isActive: function () { return room !== null; },
    start: start,
    leave: leave,
    toggleMute: toggleMute,
    toggleCam: toggleCam,
    interrupt: interrupt,
    /**
     * Best-effort teardown from beforeunload. A keepalive fetch (not
     * sendBeacon) so csrf.js can attach the X-CSRF-Token header.
     */
    unload: function () {
      if (conversationId) {
        try {
          fetch(API + '/session/' + encodeURIComponent(conversationId) + '/end', { method: 'POST', keepalive: true })
            .catch(function () { /* best effort */ });
        } catch (_) { /* best effort */ }
      }
      teardownRoom();
    },
  };
})();
