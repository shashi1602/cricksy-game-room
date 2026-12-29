const crypto = require("crypto");
const config = require("./config");

/** @typedef {'waiting' | 'playing' | 'full'} RoomStatus */

/**
 * @typedef {Object} PublicTeam
 * @property {string} id
 * @property {string} name
 * @property {string} shortCode
 * @property {string | undefined} flagEmoji
 * @property {string} primaryColor
 * @property {string} secondaryColor
 */

/**
 * @typedef {Object} RoomPlayer
 * @property {string} id
 * @property {string} name
 * @property {string | null} socketId
 * @property {boolean} connected
 * @property {number | null} disconnectTimer
 * @property {PublicTeam | null} team
 * @property {boolean | undefined} isSystem
 */

/**
 * @typedef {Object} GameRoom
 * @property {string} roomId
 * @property {string} hostId
 * @property {string | null} guestId
 * @property {RoomStatus} status
 * @property {RoomPlayer} host
 * @property {RoomPlayer | null} guest
 * @property {number} createdAt
 * @property {number | null} playingStartedAt
 * @property {string | null} tournamentId
 */

/** @type {Map<string, GameRoom>} */
const rooms = new Map();

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateRoomCode() {
  const bytes = crypto.randomBytes(config.ROOM_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < config.ROOM_CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function uniqueRoomCode() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const code = generateRoomCode();
    if (!rooms.has(code)) {
      return code;
    }
  }
  throw new Error("Failed to generate a unique room code");
}

function normalizeTeam(team) {
  if (!team || typeof team !== "object") {
    return null;
  }

  const id = String(team.id || "").trim();
  const name = String(team.name || "").trim();
  const shortCode = String(team.shortCode || "").trim();

  if (!id || !name || !shortCode) {
    return null;
  }

  return {
    id,
    name,
    shortCode,
    flagEmoji: team.flagEmoji ? String(team.flagEmoji) : undefined,
    primaryColor: String(team.primaryColor || "#2E6BE6"),
    secondaryColor: String(team.secondaryColor || "#E8463C")
  };
}

function publicTeamFromPlayer(player) {
  if (!player?.team) {
    return null;
  }

  return {
    id: player.team.id,
    name: player.team.name,
    shortCode: player.team.shortCode,
    flagEmoji: player.team.flagEmoji,
    primaryColor: player.team.primaryColor,
    secondaryColor: player.team.secondaryColor
  };
}

function determineFirstBattingPlayerId(room) {
  const hash = crypto
    .createHash("sha256")
    .update(`${room.roomId}:${room.hostId}:${room.guestId || ""}`)
    .digest();
  return hash[0] % 2 === 0 ? room.hostId : room.guestId;
}

function publicRoomState(room) {
  const state = {
    roomId: room.roomId,
    hostId: room.hostId,
    guestId: room.guestId,
    status: room.status,
    hostName: room.host.name,
    guestName: room.guest?.name ?? null,
    hostConnected: room.host.connected,
    guestConnected: room.guest?.connected ?? false,
    tournamentId: room.tournamentId ?? null,
    hostTeam: publicTeamFromPlayer(room.host),
    guestTeam: publicTeamFromPlayer(room.guest)
  };

  if (room.status === "playing" && room.firstBattingPlayerId) {
    state.firstBattingPlayerId = room.firstBattingPlayerId;
  }

  return state;
}

function clearDisconnectTimer(player) {
  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  }
}

function deleteRoom(code) {
  const room = rooms.get(code);
  if (!room) {
    return;
  }
  if (room.host.disconnectTimer) {
    clearTimeout(room.host.disconnectTimer);
  }
  if (room.guest?.disconnectTimer) {
    clearTimeout(room.guest.disconnectTimer);
  }
  rooms.delete(code);
}

function scheduleRoomCleanup(code, onClose) {
  setTimeout(() => {
    const room = rooms.get(code);
    if (!room) {
      return;
    }
    const idle = Date.now() - room.createdAt > config.ROOM_TTL_MS;
    const abandoned =
      !room.host.connected && (!room.guest || !room.guest.connected) && room.status !== "playing";
    const activeMatch =
      room.status === "playing" &&
      (room.host.connected || isGuestReady(room)) &&
      Date.now() - (room.playingStartedAt ?? room.createdAt) < 6 * 60 * 60 * 1000;

    if ((idle && !activeMatch) || abandoned) {
      deleteRoom(code);
      onClose?.(code, "expired");
      return;
    }

    // A live match is still running — check again after another TTL window.
    scheduleRoomCleanup(code, onClose);
  }, config.ROOM_TTL_MS);
}

function createRoom(hostId, hostName, options = {}) {
  const roomId = uniqueRoomCode();
  const hostTeam = normalizeTeam(options.team);

  const room = {
    roomId,
    hostId,
    guestId: null,
    status: "waiting",
    host: {
      id: hostId,
      name: hostName || "Host",
      socketId: null,
      connected: false,
      disconnectTimer: null,
      team: hostTeam
    },
    guest: null,
    createdAt: Date.now(),
    playingStartedAt: null,
    tournamentId: options.tournamentId ? String(options.tournamentId) : null
  };
  rooms.set(roomId, room);
  return room;
}

function createMatchedRoom(hostEntry, guestEntry, tournamentId) {
  const room = createRoom(hostEntry.playerId, hostEntry.playerName, {
    tournamentId,
    team: hostEntry.team
  });

  room.guestId = guestEntry.playerId;
  room.guest = {
    id: guestEntry.playerId,
    name: guestEntry.playerName || "Guest",
    socketId: null,
    connected: false,
    disconnectTimer: null,
    team: normalizeTeam(guestEntry.team)
  };
  room.status = "full";

  return room;
}

function createSystemMatchedRoom(hostEntry, systemGuestEntry, tournamentId) {
  const room = createRoom(hostEntry.playerId, hostEntry.playerName, {
    tournamentId,
    team: hostEntry.team
  });

  room.guestId = systemGuestEntry.playerId;
  room.guest = {
    id: systemGuestEntry.playerId,
    name: systemGuestEntry.playerName || "Opponent",
    socketId: null,
    connected: true,
    disconnectTimer: null,
    isSystem: true,
    team: normalizeTeam(systemGuestEntry.team)
  };
  room.status = "full";

  return room;
}

function isSystemGuest(room) {
  return room.guest?.isSystem === true;
}

function isGuestReady(room) {
  return isSystemGuest(room) || room.guest?.connected === true;
}

function isRoomReady(room) {
  return room.host.connected && isGuestReady(room) && room.status === "full";
}

function getRoom(code) {
  return rooms.get(code.toUpperCase()) ?? null;
}

function joinRoom(code, guestId, guestName, options = {}) {
  const room = getRoom(code);
  if (!room) {
    return { ok: false, error: "ROOM_NOT_FOUND", message: "Room not found or has expired." };
  }

  // The host re-entering their own code (e.g. after an app restart) is a
  // rejoin, never a "room full" rejection.
  if (room.hostId === guestId) {
    return { ok: true, room, rejoin: true };
  }

  const guestTeam = normalizeTeam(options.team);

  if (room.tournamentId && guestTeam && room.host.team && guestTeam.id === room.host.team.id) {
    return {
      ok: false,
      error: "SAME_TEAM",
      message: "Pick a different team to represent in this tournament match."
    };
  }

  if (room.status === "full" || room.guestId) {
    if (room.guestId === guestId) {
      if (guestTeam && room.guest) {
        room.guest.team = guestTeam;
      }
      return { ok: true, room, rejoin: true };
    }
    return {
      ok: false,
      error: "ROOM_FULL",
      message: "Room is Full (Max 2 Players)"
    };
  }

  room.guestId = guestId;
  room.guest = {
    id: guestId,
    name: guestName || "Guest",
    socketId: null,
    connected: false,
    disconnectTimer: null,
    team: guestTeam
  };
  room.status = "full";

  return { ok: true, room, rejoin: false };
}

function attachSocket(room, playerId, socketId) {
  const isHost = room.hostId === playerId;
  const player = isHost ? room.host : room.guest;

  if (!player || player.id !== playerId) {
    return { ok: false, error: "NOT_IN_ROOM", message: "Player is not a member of this room." };
  }

  clearDisconnectTimer(player);
  player.socketId = socketId;
  player.connected = true;

  return { ok: true, role: isHost ? "host" : "guest" };
}

function detachSocket(room, socketId, onGraceExpired) {
  const hostMatch = room.host.socketId === socketId;
  const guestMatch = room.guest?.socketId === socketId;
  const player = hostMatch ? room.host : guestMatch ? room.guest : null;

  if (!player) {
    return null;
  }

  player.socketId = null;
  player.connected = false;

  const graceMs =
    room.status === "playing" ? config.MATCH_RECONNECT_GRACE_MS : config.RECONNECT_GRACE_MS;

  clearDisconnectTimer(player);
  player.disconnectTimer = setTimeout(() => {
    player.disconnectTimer = null;
    onGraceExpired(room, player);
  }, graceMs);

  return player;
}

function markPlaying(room) {
  room.status = "playing";
  room.playingStartedAt = Date.now();
  if (!room.firstBattingPlayerId && room.guestId) {
    room.firstBattingPlayerId = determineFirstBattingPlayerId(room);
  }
}

/**
 * Clears the guest seat and returns the room to a host-only lobby so the
 * creator can invite again without opening a new room code.
 */
function removeGuestAndReset(room) {
  if (room.guest) {
    clearDisconnectTimer(room.guest);
  }
  room.guestId = null;
  room.guest = null;
  room.status = "waiting";
  room.playingStartedAt = null;
  room.firstBattingPlayerId = null;
}

function getPlayerById(room, playerId) {
  if (room.host.id === playerId) {
    return room.host;
  }
  if (room.guest?.id === playerId) {
    return room.guest;
  }
  return null;
}

module.exports = {
  rooms,
  createRoom,
  createMatchedRoom,
  createSystemMatchedRoom,
  getRoom,
  joinRoom,
  attachSocket,
  detachSocket,
  deleteRoom,
  markPlaying,
  removeGuestAndReset,
  publicRoomState,
  getPlayerById,
  scheduleRoomCleanup,
  normalizeTeam,
  isSystemGuest,
  isGuestReady,
  isRoomReady
};
