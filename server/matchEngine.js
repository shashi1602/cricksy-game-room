/**
 * Authoritative multiplayer match engine.
 *
 * Owns the entire ball-by-ball state for every room: toss order, innings,
 * scores, wickets, targets and the winner. Clients only submit moves and
 * render the broadcast snapshots — they never compute outcomes locally.
 *
 * Ball lifecycle (per ball):
 *   waiting   → both players may submit exactly one move (1-6)
 *   revealed  → both moves locked, outcome computed, broadcast to the room
 *   (hold)    → fixed reveal window so both clients finish animations
 *   completed → appended to the immutable ball log, next ball begins
 *
 * All mutations happen synchronously inside this module (Node's single
 * thread makes each submit/resolve atomic), and every broadcast snapshot
 * carries a monotonically increasing `version` so clients can drop stale
 * or out-of-order updates.
 */
const crypto = require("crypto");

const BALLS_PER_INNINGS = 6;
const MOVE_TIMEOUT_MS = 10_000;
/** Extra server-side slack after the visible deadline before forcing a dot ball. */
const TIMEOUT_GRACE_MS = 1_000;
/** How long both clients get to play the reveal animation before the next ball. */
const REVEAL_HOLD_MS = 2_400;
const INNINGS_BREAK_MS = 3_200;
/** Max wait for both clients to signal ready before ball 1 starts anyway. */
const START_FALLBACK_MS = 12_000;
const SYSTEM_MOVE_MIN_DELAY_MS = 1_100;
const SYSTEM_MOVE_MAX_DELAY_MS = 3_600;

/** @type {Map<string, object>} roomId -> match */
const matches = new Map();

let io = null;

function initMatchEngine(server) {
  io = server;
}

function log(roomId, event, data = {}) {
  console.log(JSON.stringify({ tag: "match", roomId, event, at: Date.now(), ...data }));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function createMatchId() {
  return `m-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

function createInning(battingPlayerId) {
  return {
    battingPlayerId,
    score: 0,
    balls: 0,
    out: false,
    boundaries: 0,
    highestStreak: 0,
    history: []
  };
}

function otherPlayerId(match, playerId) {
  return match.playerIds[0] === playerId ? match.playerIds[1] : match.playerIds[0];
}

function clearTimer(match, key) {
  if (match.timers[key]) {
    clearTimeout(match.timers[key]);
    match.timers[key] = null;
  }
}

function clearAllTimers(match) {
  for (const key of Object.keys(match.timers)) {
    clearTimer(match, key);
  }
}

/**
 * Creates the authoritative match for a room. Idempotent — an existing
 * unfinished match is returned untouched so rejoin never resets state.
 */
function ensureMatch(room) {
  const existing = matches.get(room.roomId);
  if (existing) {
    return existing;
  }

  const firstBattingPlayerId = room.firstBattingPlayerId || room.hostId;
  const secondBattingPlayerId = firstBattingPlayerId === room.hostId ? room.guestId : room.hostId;

  const match = buildMatch(room, firstBattingPlayerId, secondBattingPlayerId);
  matches.set(room.roomId, match);
  log(room.roomId, "match_created", { matchId: match.matchId, firstBattingPlayerId });
  scheduleStartFallback(match);
  scheduleSystemReady(match);
  return match;
}

function buildMatch(room, firstBattingPlayerId, secondBattingPlayerId) {
  const systemPlayerIds = new Set();
  if (room.guest?.isSystem) {
    systemPlayerIds.add(room.guestId);
  }

  return {
    matchId: createMatchId(),
    roomId: room.roomId,
    version: 0,
    /** briefing → playing → inningsBreak → playing → finished */
    status: "briefing",
    paused: false,
    playerIds: [room.hostId, room.guestId],
    players: {
      [room.hostId]: { name: room.host.name, connected: room.host.connected },
      [room.guestId]: {
        name: room.guest?.name ?? "Guest",
        connected: room.guest?.isSystem ? true : Boolean(room.guest?.connected)
      }
    },
    systemPlayerIds,
    firstBattingPlayerId,
    currentInningIndex: 0,
    target: null,
    innings: [createInning(firstBattingPlayerId), createInning(secondBattingPlayerId)],
    ballSeq: 0,
    currentBall: null,
    /** Immutable log of completed balls — completed balls can never change. */
    completedBalls: [],
    lastBall: null,
    readyPlayerIds: new Set(),
    rematchPlayerIds: new Set(),
    /** Set when a ball should start but the match is paused (reconnect wait). */
    awaitingBallStart: false,
    result: null,
    timers: {
      ball: null,
      phase: null,
      startFallback: null,
      bot: null
    }
  };
}

function getMatch(roomId) {
  return matches.get(roomId) ?? null;
}

function deleteMatch(roomId) {
  const match = matches.get(roomId);
  if (!match) {
    return;
  }
  clearAllTimers(match);
  matches.delete(roomId);
  log(roomId, "match_deleted", { matchId: match.matchId });
}

/** ── Snapshot / broadcast ─────────────────────────────────────────────── */

function snapshot(match) {
  return {
    matchId: match.matchId,
    roomId: match.roomId,
    version: match.version,
    status: match.status,
    paused: match.paused,
    firstBattingPlayerId: match.firstBattingPlayerId,
    currentInningIndex: match.currentInningIndex,
    target: match.target,
    ballsPerInnings: BALLS_PER_INNINGS,
    innings: match.innings.map((inning) => ({
      battingPlayerId: inning.battingPlayerId,
      score: inning.score,
      balls: inning.balls,
      out: inning.out,
      boundaries: inning.boundaries,
      highestStreak: inning.highestStreak,
      history: [...inning.history]
    })),
    currentBall: match.currentBall
      ? {
          ballId: match.currentBall.ballId,
          seq: match.currentBall.seq,
          status: match.currentBall.status,
          // Moves stay hidden while waiting — clients only learn who submitted.
          submitted: Object.fromEntries(
            match.playerIds.map((id) => [id, match.currentBall.moves[id] !== undefined])
          ),
          deadlineAt: match.currentBall.deadlineAt
        }
      : null,
    lastBall: match.lastBall ? { ...match.lastBall, moves: { ...match.lastBall.moves } } : null,
    result: match.result ? { ...match.result } : null,
    rematch: Object.fromEntries(match.playerIds.map((id) => [id, match.rematchPlayerIds.has(id)])),
    players: Object.fromEntries(
      match.playerIds.map((id) => [id, { name: match.players[id]?.name ?? "Player", connected: Boolean(match.players[id]?.connected) }])
    ),
    serverTime: Date.now()
  };
}

function broadcastState(roomId) {
  const match = matches.get(roomId);
  if (!match || !io) {
    return;
  }
  match.version += 1;
  io.to(roomId).emit("match:state", snapshot(match));
}

function emitStateToSocket(roomId, socket) {
  const match = matches.get(roomId);
  if (!match || !socket) {
    return;
  }
  match.version += 1;
  socket.emit("match:state", snapshot(match));
}

/** ── Match start ──────────────────────────────────────────────────────── */

function scheduleStartFallback(match) {
  clearTimer(match, "startFallback");
  match.timers.startFallback = setTimeout(() => {
    match.timers.startFallback = null;
    if (match.status === "briefing") {
      log(match.roomId, "start_fallback_fired", { matchId: match.matchId });
      beginPlay(match);
    }
  }, START_FALLBACK_MS);
}

function scheduleSystemReady(match) {
  for (const systemId of match.systemPlayerIds) {
    match.readyPlayerIds.add(systemId);
  }
}

function markClientReady(roomId, playerId) {
  const match = matches.get(roomId);
  if (!match) {
    return { ok: false, error: "MATCH_NOT_FOUND", message: "No active match for this room." };
  }

  if (match.status !== "briefing") {
    return { ok: true, alreadyStarted: true };
  }

  if (!match.playerIds.includes(playerId)) {
    return { ok: false, error: "NOT_IN_MATCH", message: "You are not part of this match." };
  }

  match.readyPlayerIds.add(playerId);
  log(roomId, "client_ready", { playerId, readyCount: match.readyPlayerIds.size });

  if (match.playerIds.every((id) => match.readyPlayerIds.has(id))) {
    beginPlay(match);
  }
  return { ok: true };
}

function beginPlay(match) {
  if (match.status !== "briefing") {
    return;
  }
  clearTimer(match, "startFallback");
  match.status = "playing";
  log(match.roomId, "play_begins", { matchId: match.matchId });
  startBall(match);
}

/** ── Ball lifecycle ───────────────────────────────────────────────────── */

function startBall(match) {
  if (match.status !== "playing") {
    return;
  }

  if (match.paused) {
    match.awaitingBallStart = true;
    broadcastState(match.roomId);
    return;
  }

  match.awaitingBallStart = false;
  match.ballSeq += 1;
  match.currentBall = {
    ballId: `${match.matchId}:${match.ballSeq}`,
    seq: match.ballSeq,
    status: "waiting",
    moves: {},
    startedAt: Date.now(),
    deadlineAt: Date.now() + MOVE_TIMEOUT_MS
  };

  log(match.roomId, "ball_started", {
    ballId: match.currentBall.ballId,
    inning: match.currentInningIndex
  });

  clearTimer(match, "ball");
  match.timers.ball = setTimeout(() => {
    match.timers.ball = null;
    handleBallTimeout(match);
  }, MOVE_TIMEOUT_MS + TIMEOUT_GRACE_MS);

  scheduleSystemMove(match);
  broadcastState(match.roomId);
}

function scheduleSystemMove(match) {
  clearTimer(match, "bot");
  const systemId = match.playerIds.find((id) => match.systemPlayerIds.has(id));
  if (!systemId || !match.currentBall) {
    return;
  }

  const delay = randomInt(SYSTEM_MOVE_MIN_DELAY_MS, SYSTEM_MOVE_MAX_DELAY_MS);
  const ballId = match.currentBall.ballId;
  match.timers.bot = setTimeout(() => {
    match.timers.bot = null;
    submitMove(match.roomId, systemId, ballId, randomInt(1, 6));
  }, delay);
}

/**
 * Records a player's move for the current ball. Atomic and idempotent:
 * the first write per player wins, replays of the same move are acked as
 * duplicates, and mismatched ballIds (stale clients, replays after
 * refresh) are rejected so a ball can never be played twice.
 */
function submitMove(roomId, playerId, ballId, move) {
  const match = matches.get(roomId);
  if (!match) {
    return { ok: false, error: "MATCH_NOT_FOUND", message: "No active match for this room." };
  }

  if (!match.playerIds.includes(playerId)) {
    return { ok: false, error: "NOT_IN_MATCH", message: "You are not part of this match." };
  }

  if (match.status !== "playing" || !match.currentBall) {
    return { ok: false, error: "NOT_ACCEPTING_MOVES", message: "The match is not accepting moves right now." };
  }

  const ball = match.currentBall;
  if (ball.ballId !== ballId) {
    return { ok: false, error: "BALL_MISMATCH", message: "This ball has already been played." };
  }

  if (ball.status !== "waiting") {
    return { ok: false, error: "BALL_LOCKED", message: "This ball is already locked." };
  }

  const normalizedMove = Number(move);
  if (!Number.isInteger(normalizedMove) || normalizedMove < 1 || normalizedMove > 6) {
    return { ok: false, error: "INVALID_MOVE", message: "Move must be a number from 1 to 6." };
  }

  if (ball.moves[playerId] !== undefined) {
    // Duplicate tap / network retry — keep the first submission.
    return { ok: true, duplicate: true, ballId };
  }

  ball.moves[playerId] = normalizedMove;
  log(roomId, "move_submitted", { ballId, playerId });

  const bothSubmitted = match.playerIds.every((id) => ball.moves[id] !== undefined);
  if (bothSubmitted) {
    resolveBall(match, false);
  } else {
    broadcastState(roomId);
  }

  return { ok: true, ballId };
}

function handleBallTimeout(match) {
  if (match.status !== "playing" || !match.currentBall || match.currentBall.status !== "waiting") {
    return;
  }
  if (match.paused) {
    // Deadline is re-issued on resume; never burn balls while paused.
    return;
  }

  log(match.roomId, "ball_timeout", { ballId: match.currentBall.ballId });
  resolveBall(match, true);
}

/**
 * Locks the ball, computes the single authoritative outcome and broadcasts
 * it. Missing moves (timeouts) count as 0: a timed-out batter scores
 * nothing, a timed-out bowler cannot take a wicket.
 */
function resolveBall(match, timedOut) {
  const ball = match.currentBall;
  if (!ball || ball.status !== "waiting") {
    return;
  }

  clearTimer(match, "ball");
  clearTimer(match, "bot");
  ball.status = "revealed";

  for (const id of match.playerIds) {
    if (ball.moves[id] === undefined) {
      ball.moves[id] = 0;
    }
  }

  const inning = match.innings[match.currentInningIndex];
  const battingPlayerId = inning.battingPlayerId;
  const bowlingPlayerId = otherPlayerId(match, battingPlayerId);
  const battingMove = ball.moves[battingPlayerId];
  const bowlingMove = ball.moves[bowlingPlayerId];

  const bothRealMoves = battingMove >= 1 && bowlingMove >= 1;
  const out = bothRealMoves && battingMove === bowlingMove;
  const runsAdded = out ? 0 : battingMove >= 1 ? battingMove : 0;

  inning.balls += 1;
  if (out) {
    inning.out = true;
    inning.history.push(battingMove);
  } else if (runsAdded > 0) {
    inning.score += runsAdded;
    if (runsAdded >= 4) {
      inning.boundaries += 1;
    }
    inning.history.push(battingMove);
    inning.highestStreak = Math.max(inning.highestStreak, inning.history.length);
  }

  const resolved = {
    ballId: ball.ballId,
    seq: ball.seq,
    inningIndex: match.currentInningIndex,
    battingPlayerId,
    moves: { ...ball.moves },
    out,
    runsAdded,
    timedOut: battingMove === 0 || bowlingMove === 0,
    scoreAfter: inning.score,
    ballsAfter: inning.balls,
    target: match.target,
    resolvedAt: Date.now()
  };

  match.completedBalls.push(resolved);
  match.lastBall = resolved;

  log(match.roomId, "ball_resolved", {
    ballId: ball.ballId,
    out,
    runsAdded,
    score: inning.score,
    balls: inning.balls,
    timedOut: resolved.timedOut,
    forcedByTimeout: Boolean(timedOut)
  });

  broadcastState(match.roomId);

  clearTimer(match, "phase");
  match.timers.phase = setTimeout(() => {
    match.timers.phase = null;
    advanceAfterReveal(match);
  }, REVEAL_HOLD_MS);
}

function advanceAfterReveal(match) {
  if (match.status !== "playing") {
    return;
  }

  const inningIndex = match.currentInningIndex;
  const inning = match.innings[inningIndex];
  const inningComplete = inning.out || inning.balls >= BALLS_PER_INNINGS;
  const targetReached =
    inningIndex === 1 && match.target !== null && inning.score >= match.target;

  match.currentBall = null;

  if (inningIndex === 0 && inningComplete) {
    match.target = inning.score + 1;
    match.status = "inningsBreak";
    log(match.roomId, "innings_break", { target: match.target });
    broadcastState(match.roomId);

    clearTimer(match, "phase");
    match.timers.phase = setTimeout(() => {
      match.timers.phase = null;
      if (match.status !== "inningsBreak") {
        return;
      }
      match.currentInningIndex = 1;
      match.status = "playing";
      startBall(match);
    }, INNINGS_BREAK_MS);
    return;
  }

  if (inningIndex === 1 && (inningComplete || targetReached)) {
    finishMatch(match, "completed");
    return;
  }

  startBall(match);
}

function finishMatch(match, reason, forcedWinnerPlayerId = null) {
  if (match.status === "finished") {
    return;
  }

  clearAllTimers(match);
  match.currentBall = null;
  match.status = "finished";

  let winnerPlayerId = forcedWinnerPlayerId;
  if (!winnerPlayerId && reason === "completed") {
    const [first, second] = match.innings;
    if (first.score !== second.score) {
      winnerPlayerId = first.score > second.score ? first.battingPlayerId : second.battingPlayerId;
    }
  }

  match.result = {
    winnerPlayerId: winnerPlayerId ?? null,
    reason,
    finishedAt: Date.now()
  };

  log(match.roomId, "match_finished", {
    matchId: match.matchId,
    winnerPlayerId: match.result.winnerPlayerId,
    reason,
    scores: match.innings.map((inning) => `${inning.battingPlayerId}:${inning.score}`)
  });

  broadcastState(match.roomId);
}

/** ── Disconnect / reconnect ───────────────────────────────────────────── */

function handlePlayerDisconnected(roomId, playerId) {
  const match = matches.get(roomId);
  if (!match || !match.playerIds.includes(playerId) || match.systemPlayerIds.has(playerId)) {
    return;
  }

  if (match.players[playerId]) {
    match.players[playerId].connected = false;
  }

  if (match.status === "finished") {
    broadcastState(roomId);
    return;
  }

  match.paused = true;
  clearTimer(match, "ball");
  log(roomId, "match_paused", { playerId });
  broadcastState(roomId);
}

function handlePlayerReconnected(roomId, playerId) {
  const match = matches.get(roomId);
  if (!match || !match.playerIds.includes(playerId)) {
    return;
  }

  if (match.players[playerId]) {
    match.players[playerId].connected = true;
  }

  const everyoneConnected = match.playerIds.every(
    (id) => match.systemPlayerIds.has(id) || match.players[id]?.connected
  );

  if (!everyoneConnected || match.status === "finished") {
    broadcastState(roomId);
    return;
  }

  if (!match.paused) {
    broadcastState(roomId);
    return;
  }

  match.paused = false;
  log(roomId, "match_resumed", { playerId });

  if (match.awaitingBallStart) {
    startBall(match);
    return;
  }

  if (match.status === "playing" && match.currentBall && match.currentBall.status === "waiting") {
    // Fresh full deadline so neither player is punished for the outage.
    match.currentBall.deadlineAt = Date.now() + MOVE_TIMEOUT_MS;
    clearTimer(match, "ball");
    match.timers.ball = setTimeout(() => {
      match.timers.ball = null;
      handleBallTimeout(match);
    }, MOVE_TIMEOUT_MS + TIMEOUT_GRACE_MS);
  }

  broadcastState(roomId);
}

/** A player permanently left mid-match: the remaining player wins. */
function forfeitMatch(roomId, leaverPlayerId) {
  const match = matches.get(roomId);
  if (!match || match.status === "finished") {
    return;
  }

  const winnerPlayerId = otherPlayerId(match, leaverPlayerId);
  log(roomId, "match_forfeited", { leaverPlayerId, winnerPlayerId });
  finishMatch(match, "forfeit", winnerPlayerId);
}

/** ── Rematch ──────────────────────────────────────────────────────────── */

function requestRematch(roomId, playerId, room) {
  const match = matches.get(roomId);
  if (!match) {
    return { ok: false, error: "MATCH_NOT_FOUND", message: "No match to replay." };
  }

  if (match.status !== "finished") {
    return { ok: false, error: "MATCH_ACTIVE", message: "The match is still in progress." };
  }

  if (!match.playerIds.includes(playerId)) {
    return { ok: false, error: "NOT_IN_MATCH", message: "You are not part of this match." };
  }

  const opponentId = otherPlayerId(match, playerId);
  const opponentAvailable =
    match.systemPlayerIds.has(opponentId) || match.players[opponentId]?.connected;

  if (!opponentAvailable) {
    return { ok: false, error: "OPPONENT_LEFT", message: "Your opponent has left the room." };
  }

  match.rematchPlayerIds.add(playerId);
  for (const systemId of match.systemPlayerIds) {
    match.rematchPlayerIds.add(systemId);
  }
  log(roomId, "rematch_requested", { playerId });

  if (match.playerIds.every((id) => match.rematchPlayerIds.has(id))) {
    // Swap the batting order for variety, then start a brand new match.
    const previousFirst = match.firstBattingPlayerId;
    const nextFirst = otherPlayerId(match, previousFirst);
    clearAllTimers(match);
    matches.delete(roomId);

    room.firstBattingPlayerId = nextFirst;
    const nextMatch = ensureMatch(room);
    log(roomId, "rematch_started", { matchId: nextMatch.matchId, firstBattingPlayerId: nextFirst });
    broadcastState(roomId);
    return { ok: true, started: true };
  }

  broadcastState(roomId);
  return { ok: true, started: false };
}

module.exports = {
  BALLS_PER_INNINGS,
  MOVE_TIMEOUT_MS,
  initMatchEngine,
  ensureMatch,
  getMatch,
  deleteMatch,
  markClientReady,
  submitMove,
  requestRematch,
  handlePlayerDisconnected,
  handlePlayerReconnected,
  forfeitMatch,
  broadcastState,
  emitStateToSocket,
  snapshot
};
