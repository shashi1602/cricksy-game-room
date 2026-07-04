const config = require("./config");
const { createMatchedRoom, createSystemMatchedRoom, normalizeTeam } = require("./roomManager");
const { pickSystemPlayerName, createSystemPlayerId } = require("./systemPlayers");

/** @typedef {Object} QueueEntry
 * @property {string} playerId
 * @property {string} playerName
 * @property {string} teamId
 * @property {ReturnType<typeof normalizeTeam>} team
 * @property {string | null} socketId
 * @property {number} joinedAt
 * @property {ReturnType<typeof normalizeTeam>[]} opponentTeamPool
 * @property {ReturnType<typeof setTimeout> | null} timeoutId
 */

/** @type {Map<string, Map<string, QueueEntry>>} */
const queues = new Map();

/** @type {((result: { tournamentId: string, room: object, hostEntry: QueueEntry, guestEntry: QueueEntry }) => void) | null} */
let onSystemMatched = null;

function setSystemMatchCallback(callback) {
  onSystemMatched = callback;
}

function getQueue(tournamentId) {
  const key = String(tournamentId);
  if (!queues.has(key)) {
    queues.set(key, new Map());
  }
  return queues.get(key);
}

function normalizeOpponentTeamPool(pool, excludeTeamId) {
  if (!Array.isArray(pool)) {
    return [];
  }

  const seen = new Set();
  const normalized = [];

  for (const team of pool) {
    const next = normalizeTeam(team);
    if (!next || next.id === excludeTeamId || seen.has(next.id)) {
      continue;
    }
    seen.add(next.id);
    normalized.push(next);
  }

  return normalized;
}

function clearEntryTimeout(entry) {
  if (entry?.timeoutId) {
    clearTimeout(entry.timeoutId);
    entry.timeoutId = null;
  }
}

function findCompatiblePair(queue) {
  const entries = [...queue.values()];

  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[i].teamId !== entries[j].teamId) {
        return [entries[i], entries[j]];
      }
    }
  }

  return null;
}

function pickRandomTeam(pool) {
  if (!pool.length) {
    return null;
  }
  return pool[Math.floor(Math.random() * pool.length)] ?? null;
}

function createSystemMatch(tournamentId, waitingEntry) {
  const pool = waitingEntry.opponentTeamPool;
  const team = pickRandomTeam(pool);

  if (!team) {
    return { ok: false, error: "NO_OPPONENT_TEAMS", message: "No eligible opponent teams available." };
  }

  const guestEntry = {
    playerId: createSystemPlayerId(),
    playerName: pickSystemPlayerName(),
    teamId: team.id,
    team,
    socketId: null,
    joinedAt: Date.now(),
    opponentTeamPool: [],
    timeoutId: null
  };

  const room = createSystemMatchedRoom(waitingEntry, guestEntry, String(tournamentId));

  return {
    ok: true,
    status: "matched",
    room,
    hostEntry: waitingEntry,
    guestEntry
  };
}

function scheduleSystemMatchTimeout(tournamentId, playerId) {
  const queue = getQueue(tournamentId);
  const entry = queue.get(playerId);
  if (!entry) {
    return;
  }

  clearEntryTimeout(entry);

  entry.timeoutId = setTimeout(() => {
    entry.timeoutId = null;

    const current = queue.get(playerId);
    if (!current || current !== entry) {
      return;
    }

    clearEntryTimeout(entry);
    queue.delete(playerId);

    const result = createSystemMatch(tournamentId, entry);
    if (!result.ok) {
      return;
    }

    onSystemMatched?.({
      tournamentId: String(tournamentId),
      room: result.room,
      hostEntry: result.hostEntry,
      guestEntry: result.guestEntry
    });
  }, config.QUEUE_TIMEOUT_MS);
}

function joinQueue(tournamentId, playerId, playerName, team, opponentTeamPool = []) {
  const normalizedTeam = normalizeTeam(team);
  const teamId = String(team?.id || normalizedTeam?.id || "").trim();
  const pool = normalizeOpponentTeamPool(opponentTeamPool, teamId);

  if (!playerId || !teamId || !normalizedTeam) {
    return { ok: false, error: "INVALID_PAYLOAD", message: "playerId and team are required." };
  }

  if (!pool.length) {
    return {
      ok: false,
      error: "INVALID_PAYLOAD",
      message: "At least one eligible opponent team is required."
    };
  }

  const queue = getQueue(tournamentId);

  const existing = queue.get(playerId);
  if (existing) {
    clearEntryTimeout(existing);
    queue.delete(playerId);
  }

  const entry = {
    playerId,
    playerName: playerName || "Player",
    teamId,
    team: normalizedTeam,
    socketId: null,
    joinedAt: Date.now(),
    opponentTeamPool: pool,
    timeoutId: null
  };

  queue.set(playerId, entry);

  const pair = findCompatiblePair(queue);
  if (!pair) {
    scheduleSystemMatchTimeout(tournamentId, playerId);
    return { ok: true, status: "queued", position: queue.size };
  }

  const [hostEntry, guestEntry] = pair;
  clearEntryTimeout(hostEntry);
  clearEntryTimeout(guestEntry);
  queue.delete(hostEntry.playerId);
  queue.delete(guestEntry.playerId);

  const room = createMatchedRoom(hostEntry, guestEntry, String(tournamentId));

  return {
    ok: true,
    status: "matched",
    room,
    hostEntry,
    guestEntry
  };
}

function leaveQueue(tournamentId, playerId) {
  const queue = getQueue(tournamentId);
  const entry = queue.get(playerId);
  if (entry) {
    clearEntryTimeout(entry);
  }
  const removed = queue.delete(playerId);
  return { ok: true, removed };
}

function attachQueueSocket(tournamentId, playerId, socketId) {
  const queue = getQueue(tournamentId);
  const entry = queue.get(playerId);
  if (!entry) {
    return null;
  }

  entry.socketId = socketId;
  return entry;
}

function detachQueueSocket(tournamentId, playerId) {
  leaveQueue(tournamentId, playerId);
}

module.exports = {
  joinQueue,
  leaveQueue,
  attachQueueSocket,
  detachQueueSocket,
  getQueue,
  setSystemMatchCallback
};
