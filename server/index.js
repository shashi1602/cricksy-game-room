const http = require("http");
const path = require("path");
const express = require("express");
const cors = require("cors");
const { Server } = require("socket.io");
const config = require("./config");
const {
  createRoom,
  getRoom,
  joinRoom,
  attachSocket,
  detachSocket,
  deleteRoom,
  markPlaying,
  publicRoomState,
  scheduleRoomCleanup,
  isRoomReady
} = require("./roomManager");
const {
  joinQueue,
  leaveQueue,
  attachQueueSocket,
  detachQueueSocket,
  setSystemMatchCallback
} = require("./tournamentQueue");
const matchEngine = require("./matchEngine");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

matchEngine.initMatchEngine(io);

app.use(cors());
app.use(express.json());

/** ── Android App Links verification ─────────────────────────────────────── */
app.get("/.well-known/assetlinks.json", (_req, res) => {
  res.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: config.ANDROID_PACKAGE,
        sha256_cert_fingerprints: config.ANDROID_SHA256_FINGERPRINTS
      }
    }
  ]);
});

/** ── iOS Universal Links verification ───────────────────────────────────── */
app.get("/.well-known/apple-app-site-association", (_req, res) => {
  res.type("application/json");
  res.json({
    applinks: {
      apps: [],
      details: [
        {
          appID: `${config.IOS_TEAM_ID}.${config.IOS_BUNDLE_ID}`,
          paths: ["/join", "/join/*"]
        }
      ]
    }
  });
});

function joinUrl(code) {
  return `https://${config.APP_DOMAIN}/join?code=${encodeURIComponent(code)}`;
}

function scheduleRoomForMatch(room) {
  scheduleRoomCleanup(room.roomId, (code, reason) => {
    io.to(code).emit("room:closed", { roomId: code, reason });
    matchEngine.deleteMatch(code);
    deleteRoom(code);
  });
}

function emitTournamentMatchedToEntry(entry, room, role) {
  if (!entry?.socketId) {
    return;
  }

  const roomState = publicRoomState(room);
  io.to(entry.socketId).emit("tournament:matched", {
    ...roomState,
    joinUrl: joinUrl(room.roomId),
    role,
    opponentTeam: role === "host" ? roomState.guestTeam : roomState.hostTeam,
    opponentName: role === "host" ? roomState.guestName : roomState.hostName
  });
}

function emitRoomReadyIfReady(room) {
  if (!isRoomReady(room)) {
    return;
  }

  const alreadyPlaying = room.status === "playing";
  markPlaying(room);
  emitRoomState(room);
  io.to(room.roomId).emit("room:ready", publicRoomState(room));

  // Create the single authoritative match for this room (idempotent) and
  // push the initial snapshot so both clients render from the same state.
  if (!alreadyPlaying || !matchEngine.getMatch(room.roomId)) {
    matchEngine.ensureMatch(room);
  }
  matchEngine.broadcastState(room.roomId);
}

function isAndroid(userAgent) {
  return /Android/i.test(userAgent);
}

function isIOS(userAgent) {
  return /iPhone|iPad|iPod/i.test(userAgent);
}

function playStoreUrl(code) {
  const referrer = encodeURIComponent(`room_code=${code}`);
  return `https://play.google.com/store/apps/details?id=${config.ANDROID_PACKAGE}&referrer=${referrer}`;
}

function appStoreUrl() {
  return `https://apps.apple.com/app/id${config.IOS_APP_STORE_ID}`;
}

function renderJoinFallbackPage(code, userAgent) {
  const android = isAndroid(userAgent);
  const ios = isIOS(userAgent);
  const storeUrl = android ? playStoreUrl(code) : ios ? appStoreUrl() : null;
  const storeLabel = android ? "Google Play" : ios ? "App Store" : "Download";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Join ${config.GAME_NAME}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: linear-gradient(160deg, #BFE6F8 0%, #8AC8EA 50%, #5DBA51 100%);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      color: #163259;
    }
    .card {
      background: #fff;
      border-radius: 24px;
      padding: 32px 28px;
      max-width: 400px;
      width: 100%;
      text-align: center;
      border: 2px solid rgba(22,50,89,0.12);
      box-shadow: 0 12px 40px rgba(22,50,89,0.12);
    }
    h1 { font-size: 24px; font-weight: 900; margin-bottom: 8px; }
    p { font-size: 14px; color: #5a7a9a; line-height: 1.5; margin-bottom: 20px; }
    .code {
      font-size: 36px;
      font-weight: 900;
      letter-spacing: 6px;
      color: #2E6BE6;
      margin: 16px 0;
      font-family: "SF Mono", Menlo, monospace;
    }
    button, a.btn {
      display: inline-block;
      width: 100%;
      padding: 14px 20px;
      border-radius: 14px;
      font-size: 16px;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
      border: none;
      margin-bottom: 10px;
    }
    .copy-btn { background: #2E6BE6; color: #fff; }
    .store-btn { background: #FFC83D; color: #163259; }
    .hint { font-size: 12px; color: #8aa0b8; margin-top: 12px; }
    .copied { color: #2FB344; font-size: 13px; margin-top: 8px; display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Join ${config.GAME_NAME}</h1>
    <p>A friend invited you to play! Install the app, then enter this room code:</p>
    <div class="code" id="roomCode">${code}</div>
    <button class="copy-btn" id="copyBtn">Copy Room Code</button>
    <p class="copied" id="copiedMsg">Copied to clipboard!</p>
    ${storeUrl ? `<a class="btn store-btn" id="storeBtn" href="${storeUrl}">Get on ${storeLabel}</a>` : ""}
    <p class="hint">${
      ios
        ? "On iOS, copy the room code above before installing — it will be waiting for you in the app."
        : android
          ? "Your room code is preserved via the Play Store install link."
          : "Open this link on your phone to install the app."
    }</p>
  </div>
  <script>
    const code = ${JSON.stringify(code)};
    const copyBtn = document.getElementById("copyBtn");
    const copiedMsg = document.getElementById("copiedMsg");
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code);
        copiedMsg.style.display = "block";
      } catch {
        const ta = document.createElement("textarea");
        ta.value = code;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        copiedMsg.style.display = "block";
      }
    });
    ${storeUrl && ios ? `setTimeout(() => { window.location.href = ${JSON.stringify(storeUrl)}; }, 4000);` : ""}
    ${storeUrl && android ? `document.getElementById("storeBtn")?.addEventListener("click", () => {
      setTimeout(() => { window.location.href = ${JSON.stringify(storeUrl)}; }, 100);
    });` : ""}
  </script>
</body>
</html>`;
}

/** ── Deep link join route with store fallbacks ────────────────────────────── */
app.get("/join", (req, res) => {
  const code = String(req.query.code || "").toUpperCase().trim();
  const userAgent = req.get("user-agent") || "";

  if (!code || code.length !== config.ROOM_CODE_LENGTH) {
    res.status(400).send("Invalid or missing room code.");
    return;
  }

  const room = getRoom(code);
  if (!room) {
    res.status(404).send(renderJoinFallbackPage(code, userAgent));
    return;
  }

  if (isAndroid(userAgent)) {
    res.redirect(302, playStoreUrl(code));
    return;
  }

  if (isIOS(userAgent)) {
    res.send(renderJoinFallbackPage(code, userAgent));
    return;
  }

  res.send(renderJoinFallbackPage(code, userAgent));
});

/** ── REST API ─────────────────────────────────────────────────────────────── */
app.post("/api/rooms", (req, res) => {
  const hostId = String(req.body?.hostId || "").trim();
  const hostName = String(req.body?.hostName || "Host").trim();
  const tournamentId = req.body?.tournamentId ? String(req.body.tournamentId).trim() : null;
  const team = req.body?.team ?? null;

  if (!hostId) {
    res.status(400).json({ error: "hostId is required" });
    return;
  }

  const room = createRoom(hostId, hostName, { tournamentId, team });
  scheduleRoomForMatch(room);

  res.status(201).json({
    ...publicRoomState(room),
    joinUrl: joinUrl(room.roomId)
  });
});

app.get("/api/rooms/:code", (req, res) => {
  const room = getRoom(req.params.code);
  if (!room) {
    res.status(404).json({ error: "ROOM_NOT_FOUND", message: "Room not found." });
    return;
  }
  res.json(publicRoomState(room));
});

app.post("/api/rooms/:code/join", (req, res) => {
  const guestId = String(req.body?.guestId || "").trim();
  const guestName = String(req.body?.guestName || "Guest").trim();
  const team = req.body?.team ?? null;

  if (!guestId) {
    res.status(400).json({ error: "guestId is required" });
    return;
  }

  const result = joinRoom(req.params.code, guestId, guestName, { team });

  if (!result.ok) {
    const status =
      result.error === "ROOM_FULL" ? 409 : result.error === "SAME_TEAM" ? 409 : 404;
    res.status(status).json({ error: result.error, message: result.message });
    return;
  }

  io.to(result.room.roomId).emit("room:state", publicRoomState(result.room));

  res.json({
    ...publicRoomState(result.room),
    joinUrl: joinUrl(result.room.roomId),
    rejoin: result.rejoin
  });
});

app.post("/api/tournaments/:tournamentId/queue/join", (req, res) => {
  const tournamentId = String(req.params.tournamentId || "").trim();
  const playerId = String(req.body?.playerId || "").trim();
  const playerName = String(req.body?.playerName || "Player").trim();
  const team = req.body?.team ?? null;
  const opponentTeamPool = req.body?.opponentTeamPool ?? [];

  if (!tournamentId || !playerId) {
    res.status(400).json({ error: "INVALID_PAYLOAD", message: "tournamentId and playerId are required." });
    return;
  }

  const result = joinQueue(tournamentId, playerId, playerName, team, opponentTeamPool);

  if (!result.ok) {
    res.status(400).json({ error: result.error, message: result.message });
    return;
  }

  if (result.status === "queued") {
    res.status(202).json({
      status: "queued",
      tournamentId,
      position: result.position
    });
    return;
  }

  const room = result.room;
  scheduleRoomForMatch(room);

  const roomState = publicRoomState(room);

  emitTournamentMatchedToEntry(result.hostEntry, room, "host");
  emitTournamentMatchedToEntry(result.guestEntry, room, "guest");

  res.status(200).json({
    status: "matched",
    ...roomState,
    joinUrl: joinUrl(room.roomId),
    role: "host",
    opponentTeam: roomState.guestTeam,
    opponentName: roomState.guestName
  });
});

app.delete("/api/tournaments/:tournamentId/queue/:playerId", (req, res) => {
  const tournamentId = String(req.params.tournamentId || "").trim();
  const playerId = String(req.params.playerId || "").trim();

  if (!tournamentId || !playerId) {
    res.status(400).json({ error: "INVALID_PAYLOAD" });
    return;
  }

  leaveQueue(tournamentId, playerId);
  res.json({ ok: true });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    domain: config.APP_DOMAIN,
    matchEngine: true,
    protocol: 2
  });
});

/** ── Socket.io authoritative room state ───────────────────────────────────── */
function emitRoomState(room) {
  io.to(room.roomId).emit("room:state", publicRoomState(room));
}

function handleGraceExpired(room, player) {
  const code = room.roomId;
  io.to(code).emit("room:player_disconnected", {
    roomId: code,
    playerId: player.id,
    playerName: player.name,
    permanent: true
  });

  // If a match is in progress the remaining player wins by forfeit; the
  // finished snapshot is broadcast before the room closes.
  matchEngine.forfeitMatch(code, player.id);
  matchEngine.deleteMatch(code);

  deleteRoom(code);
  io.to(code).emit("room:closed", { roomId: code, reason: "player_left" });
}

setSystemMatchCallback(({ room, hostEntry }) => {
  scheduleRoomForMatch(room);
  emitTournamentMatchedToEntry(hostEntry, room, "host");
});

io.on("connection", (socket) => {
  socket.on("tournament:queue:join", (payload, ack) => {
    const tournamentId = String(payload?.tournamentId || "").trim();
    const playerId = String(payload?.playerId || "").trim();
    const playerName = String(payload?.playerName || "Player").trim();
    const team = payload?.team ?? null;
    const opponentTeamPool = payload?.opponentTeamPool ?? [];

    if (!tournamentId || !playerId) {
      ack?.({ ok: false, error: "INVALID_PAYLOAD" });
      return;
    }

    const result = joinQueue(tournamentId, playerId, playerName, team, opponentTeamPool);
    if (!result.ok) {
      ack?.({ ok: false, error: result.error, message: result.message });
      return;
    }

    attachQueueSocket(tournamentId, playerId, socket.id);
    socket.data.queueTournamentId = tournamentId;
    socket.data.queuePlayerId = playerId;

    if (result.status === "queued") {
      socket.emit("tournament:queued", { tournamentId, position: result.position });
      ack?.({ ok: true, status: "queued", position: result.position });
      return;
    }

    const room = result.room;
    scheduleRoomForMatch(room);

    const roomState = publicRoomState(room);
    const hostRole = result.hostEntry.playerId === playerId ? "host" : "guest";
    const opponentTeam = hostRole === "host" ? roomState.guestTeam : roomState.hostTeam;
    const opponentName = hostRole === "host" ? roomState.guestName : roomState.hostName;

    socket.emit("tournament:matched", {
      ...roomState,
      joinUrl: joinUrl(room.roomId),
      role: hostRole,
      opponentTeam,
      opponentName
    });

    const otherEntry = hostRole === "host" ? result.guestEntry : result.hostEntry;
    if (otherEntry.socketId && otherEntry.socketId !== socket.id) {
      io.to(otherEntry.socketId).emit("tournament:matched", {
        ...roomState,
        joinUrl: joinUrl(room.roomId),
        role: hostRole === "host" ? "guest" : "host",
        opponentTeam: hostRole === "host" ? roomState.hostTeam : roomState.guestTeam,
        opponentName: hostRole === "host" ? roomState.hostName : roomState.guestName
      });
    }

    ack?.({
      ok: true,
      status: "matched",
      ...roomState,
      joinUrl: joinUrl(room.roomId),
      role: hostRole,
      opponentTeam,
      opponentName
    });
  });

  socket.on("tournament:queue:leave", (payload, ack) => {
    const tournamentId = String(payload?.tournamentId || socket.data.queueTournamentId || "").trim();
    const playerId = String(payload?.playerId || socket.data.queuePlayerId || "").trim();

    if (tournamentId && playerId) {
      leaveQueue(tournamentId, playerId);
    }

    socket.data.queueTournamentId = null;
    socket.data.queuePlayerId = null;
    ack?.({ ok: true });
  });

  socket.on("room:join", (payload, ack) => {
    const code = String(payload?.roomCode || "").toUpperCase().trim();
    const playerId = String(payload?.playerId || "").trim();

    if (!code || !playerId) {
      ack?.({ ok: false, error: "INVALID_PAYLOAD" });
      return;
    }

    const room = getRoom(code);
    if (!room) {
      ack?.({ ok: false, error: "ROOM_NOT_FOUND", message: "Room not found or has expired." });
      return;
    }

    const isMember = room.hostId === playerId || room.guestId === playerId;
    if (!isMember) {
      if (room.guestId && room.guestId !== playerId) {
        ack?.({
          ok: false,
          error: "ROOM_FULL",
          message: "Room is Full (Max 2 Players)"
        });
        socket.emit("room:full", { roomId: code, message: "Room is Full (Max 2 Players)" });
        return;
      }
      ack?.({ ok: false, error: "NOT_AUTHORIZED" });
      return;
    }

    const attach = attachSocket(room, playerId, socket.id);
    if (!attach.ok) {
      ack?.({ ok: false, error: attach.error, message: attach.message });
      return;
    }

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    socket.data.role = attach.role;

    emitRoomState(room);

    emitRoomReadyIfReady(room);

    ack?.({ ok: true, ...publicRoomState(room), role: attach.role });

    // Rejoin mid-match: resume the paused match and sync the latest
    // snapshot directly to this socket so the client restores the exact ball.
    if (matchEngine.getMatch(code)) {
      matchEngine.handlePlayerReconnected(code, playerId);
      matchEngine.emitStateToSocket(code, socket);
    }
  });

  /** Client finished the pre-match briefing (toss banner) and is ready for ball 1. */
  socket.on("match:ready", (payload, ack) => {
    const code = String(payload?.roomCode || socket.data.roomCode || "").toUpperCase().trim();
    const playerId = String(payload?.playerId || socket.data.playerId || "").trim();

    if (!code || !playerId) {
      ack?.({ ok: false, error: "INVALID_PAYLOAD" });
      return;
    }

    ack?.(matchEngine.markClientReady(code, playerId));
  });

  /** Player submits their run for the current ball. Atomic and idempotent. */
  socket.on("match:move", (payload, ack) => {
    const code = String(payload?.roomCode || socket.data.roomCode || "").toUpperCase().trim();
    const playerId = String(payload?.playerId || socket.data.playerId || "").trim();
    const ballId = String(payload?.ballId || "").trim();
    const move = payload?.move;

    if (!code || !playerId || !ballId) {
      ack?.({ ok: false, error: "INVALID_PAYLOAD", message: "roomCode, playerId and ballId are required." });
      return;
    }

    ack?.(matchEngine.submitMove(code, playerId, ballId, move));
  });

  /** Explicit resync request (app foregrounded, listener re-attached, etc.). */
  socket.on("match:sync", (payload, ack) => {
    const code = String(payload?.roomCode || socket.data.roomCode || "").toUpperCase().trim();
    if (!code || !matchEngine.getMatch(code)) {
      ack?.({ ok: false, error: "MATCH_NOT_FOUND" });
      return;
    }
    matchEngine.emitStateToSocket(code, socket);
    ack?.({ ok: true });
  });

  /** Play again with the same opponent in the same room. */
  socket.on("match:rematch", (payload, ack) => {
    const code = String(payload?.roomCode || socket.data.roomCode || "").toUpperCase().trim();
    const playerId = String(payload?.playerId || socket.data.playerId || "").trim();

    if (!code || !playerId) {
      ack?.({ ok: false, error: "INVALID_PAYLOAD" });
      return;
    }

    const room = getRoom(code);
    if (!room) {
      ack?.({ ok: false, error: "ROOM_NOT_FOUND", message: "Room not found or has expired." });
      return;
    }

    ack?.(matchEngine.requestRematch(code, playerId, room));
  });

  /** Player intentionally leaves the room/match. */
  socket.on("room:leave", (payload, ack) => {
    const code = String(payload?.roomCode || socket.data.roomCode || "").toUpperCase().trim();
    const playerId = String(payload?.playerId || socket.data.playerId || "").trim();

    if (!code || !playerId) {
      ack?.({ ok: true });
      return;
    }

    const room = getRoom(code);
    if (room) {
      matchEngine.forfeitMatch(code, playerId);
      matchEngine.deleteMatch(code);
      deleteRoom(code);
      socket.to(code).emit("room:closed", { roomId: code, reason: "player_left" });
    }

    socket.leave(code);
    socket.data.roomCode = null;
    ack?.({ ok: true });
  });

  socket.on("disconnect", () => {
    const queueTournamentId = socket.data.queueTournamentId;
    const queuePlayerId = socket.data.queuePlayerId;
    if (queueTournamentId && queuePlayerId) {
      detachQueueSocket(queueTournamentId, queuePlayerId);
    }

    const code = socket.data.roomCode;
    const playerId = socket.data.playerId;
    if (!code || !playerId) {
      return;
    }

    const room = getRoom(code);
    if (!room) {
      return;
    }

    const player = detachSocket(room, socket.id, handleGraceExpired);
    if (!player) {
      return;
    }

    // Pause the match (if any) so no balls are lost while the player is away.
    matchEngine.handlePlayerDisconnected(code, player.id);

    io.to(code).emit("room:player_disconnected", {
      roomId: code,
      playerId: player.id,
      playerName: player.name,
      permanent: false,
      graceMs: room.status === "playing" ? config.MATCH_RECONNECT_GRACE_MS : config.RECONNECT_GRACE_MS
    });

    emitRoomState(room);
  });
});

server.listen(config.PORT, () => {
  console.log(`Cricksy Game Room server listening on :${config.PORT}`);
  console.log(`Join links: https://${config.APP_DOMAIN}/join?code=XXXXXX`);
});
