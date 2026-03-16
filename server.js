const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const ALLOWED_RANGES = new Set([10, 100, 500, 1000]);
const RECONNECT_GRACE_MS = 60000;

app.use(express.static(path.join(__dirname, "public")));

const rooms = new Map();

function makeRoomCode(length = 5) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < length; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function generateUniqueCode() {
  let code = makeRoomCode();
  while (rooms.has(code)) {
    code = makeRoomCode();
  }
  return code;
}

function safeReply(callback, payload) {
  if (typeof callback === "function") {
    callback(payload);
  }
}

function makeReconnectToken() {
  return crypto.randomBytes(24).toString("hex");
}

function createPlayer(id, name) {
  return {
    id,
    name,
    token: makeReconnectToken(),
    connected: true,
    disconnectAt: null,
  };
}

function getRole(room, socketId) {
  if (room.host.id === socketId) return "host";
  if (room.guest && room.guest.id === socketId) return "guest";
  return null;
}

function areBothConnected(room) {
  return !!room.guest && room.host.connected && room.guest.connected;
}

function clearDisconnectTimer(room, role) {
  const timer = room.disconnectTimers[role];
  if (timer) {
    clearTimeout(timer);
    room.disconnectTimers[role] = null;
  }
}

function resetForNewGame(room, resetScore = false) {
  if (resetScore) {
    room.score = { host: 0, guest: 0 };
  }

  room.phase = areBothConnected(room) ? "setting-secrets" : "lobby";
  room.pausedPhase = null;
  room.secrets = { host: null, guest: null };
  room.attempts = { host: 0, guest: 0 };
  room.privateHints = { host: "", guest: "" };
  room.rematchVotes = { host: false, guest: false };
  room.round = 1;
  room.currentTurn = room.nextStarter;
  room.nextStarter = room.nextStarter === "host" ? "guest" : "host";

  if (!room.guest) {
    room.statusText = "Waiting for Player 2 to join.";
    return;
  }

  if (room.phase === "setting-secrets") {
    room.statusText = `Both players: set your secret number (1-${room.rangeMax}).`;
  }
}

function handleDisconnectTimeout(roomCode, role) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const player = room[role];
  if (!player || player.connected) return;

  if (role === "host") {
    if (room.guest && room.guest.connected) {
      io.to(room.guest.id).emit("game:ended", {
        message: "Player 1 did not reconnect in time. Room closed.",
      });
    }
    rooms.delete(roomCode);
    return;
  }

  room.guest = null;
  room.phase = "lobby";
  room.pausedPhase = null;
  room.statusText = "Player 2 did not reconnect in time. Waiting for a new player.";
  room.secrets = { host: null, guest: null };
  room.attempts = { host: 0, guest: 0 };
  room.privateHints = { host: "", guest: "" };
  room.score = { host: 0, guest: 0 };
  room.rematchVotes = { host: false, guest: false };
  room.round = 1;
  room.currentTurn = "host";
  room.nextStarter = "host";
  room.disconnectTimers.guest = null;
  emitRoomUpdate(roomCode);
}

function getRoomPublicState(room, socketId) {
  const role = getRole(room, socketId);
  const opponentRole = role === "host" ? "guest" : "host";
  const hasOpponent = !!room.guest;

  const you = role ? room[role] : null;
  const opponent = hasOpponent ? room[opponentRole] : null;

  return {
    code: room.code,
    phase: room.phase,
    role,
    bestOf: room.bestOf,
    score: room.score,
    reconnectGraceMs: RECONNECT_GRACE_MS,
    players: {
      host: room.host.name,
      guest: room.guest ? room.guest.name : null,
    },
    you: {
      name: you ? you.name : null,
      secretSet: role ? room.secrets[role] !== null : false,
      attempts: role ? room.attempts[role] : 0,
      connected: you ? you.connected : false,
      rematchVoted: role ? room.rematchVotes[role] : false,
    },
    opponent: {
      name: opponent ? opponent.name : null,
      secretSet: opponent ? room.secrets[opponentRole] !== null : false,
      attempts: opponent ? room.attempts[opponentRole] : 0,
      connected: opponent ? opponent.connected : false,
      rematchVoted: opponent ? room.rematchVotes[opponentRole] : false,
    },
    statusText: room.statusText,
    privateHint: role ? room.privateHints[role] : "",
    rangeMax: room.rangeMax,
    round: room.round,
    turn: room.currentTurn,
    yourTurn: !!role && room.currentTurn === role,
    canSetSecret: !!role && room.phase === "setting-secrets",
    canGuess: !!role && room.phase === "guessing" && room.currentTurn === role,
    canVoteRematch: !!role && (room.phase === "finished" || room.phase === "series-finished"),
  };
}

function emitRoomUpdate(code) {
  const room = rooms.get(code);
  if (!room) return;

  [room.host, room.guest].forEach((player) => {
    if (!player) return;
    io.to(player.id).emit("room:update", getRoomPublicState(room, player.id));
  });
}

function evaluateTurnGuess(room, role, guess) {
  const targetRole = role === "host" ? "guest" : "host";
  const target = room.secrets[targetRole];
  const guesser = room[role].name;
  const nextRole = targetRole;

  room.attempts[role] += 1;

  if (guess < target) {
    room.privateHints[role] = `Round ${room.round}: ${guess} is too low.`;
    room.privateHints[targetRole] = `${guesser} guessed and was wrong.`;
    room.currentTurn = nextRole;
    room.round += 1;
    room.statusText = `${guesser} guessed too low. ${room[nextRole].name}'s turn.`;
    return;
  }

  if (guess > target) {
    room.privateHints[role] = `Round ${room.round}: ${guess} is too high.`;
    room.privateHints[targetRole] = `${guesser} guessed and was wrong.`;
    room.currentTurn = nextRole;
    room.round += 1;
    room.statusText = `${guesser} guessed too high. ${room[nextRole].name}'s turn.`;
    return;
  }

  room.privateHints[role] = `Round ${room.round}: ${guess} is correct!`;
  room.privateHints[targetRole] = `${guesser} guessed your number.`;
  room.score[role] += 1;
  room.rematchVotes = { host: false, guest: false };

  if (room.score[role] >= room.targetWins) {
    room.phase = "series-finished";
    room.statusText = `${guesser} wins the best-of-${room.bestOf} series (${room.score.host}-${room.score.guest}). Vote rematch to start a new series.`;
  } else {
    room.phase = "finished";
    room.statusText = `${guesser} wins this round. Score ${room.score.host}-${room.score.guest}. Vote rematch for next round.`;
  }
}

io.on("connection", (socket) => {
  socket.on("room:create", ({ name, rangeMax }, callback) => {
    try {
      const playerName = (name || "Player 1").trim().slice(0, 20) || "Player 1";
      const selectedRange = Number(rangeMax);
      const maxNumber = ALLOWED_RANGES.has(selectedRange) ? selectedRange : 100;
      const code = generateUniqueCode();

      const room = {
        code,
        host: createPlayer(socket.id, playerName),
        guest: null,
        phase: "lobby",
        pausedPhase: null,
        statusText: "Waiting for Player 2 to join.",
        rangeMax: maxNumber,
        secrets: { host: null, guest: null },
        attempts: { host: 0, guest: 0 },
        privateHints: { host: "", guest: "" },
        score: { host: 0, guest: 0 },
        bestOf: 3,
        targetWins: 2,
        rematchVotes: { host: false, guest: false },
        round: 1,
        currentTurn: "host",
        nextStarter: "host",
        disconnectTimers: { host: null, guest: null },
      };

      rooms.set(code, room);
      socket.join(code);
      socket.data.roomCode = code;
      socket.data.role = "host";

      safeReply(callback, { ok: true, code, role: "host", reconnectToken: room.host.token, name: room.host.name });
      emitRoomUpdate(code);
    } catch (error) {
      safeReply(callback, { ok: false, error: "Failed to create room." });
    }
  });

  socket.on("room:join", ({ code, name }, callback) => {
    const roomCode = (code || "").trim().toUpperCase();
    const room = rooms.get(roomCode);

    if (!room) {
      safeReply(callback, { ok: false, error: "Room not found." });
      return;
    }

    if (room.guest) {
      safeReply(callback, { ok: false, error: "Room already has 2 players (or waiting for reconnect)." });
      return;
    }

    if (!room.host.connected) {
      safeReply(callback, { ok: false, error: "Host is reconnecting. Try again shortly." });
      return;
    }

    const guestName = (name || "Player 2").trim().slice(0, 20) || "Player 2";
    room.guest = createPlayer(socket.id, guestName);
    clearDisconnectTimer(room, "guest");
    room.phase = "setting-secrets";
    room.pausedPhase = null;
    room.score = { host: 0, guest: 0 };
    room.rematchVotes = { host: false, guest: false };
    room.nextStarter = "host";
    room.currentTurn = "host";
    room.statusText = `Both players: set your secret number (1-${room.rangeMax}).`;

    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    socket.data.role = "guest";

    safeReply(callback, { ok: true, code: roomCode, role: "guest", reconnectToken: room.guest.token, name: room.guest.name });
    emitRoomUpdate(roomCode);
  });

  socket.on("room:reconnect", ({ code, token }, callback) => {
    const roomCode = (code || "").trim().toUpperCase();
    const reconnectToken = (token || "").trim();
    const room = rooms.get(roomCode);

    if (!room) {
      safeReply(callback, { ok: false, error: "Room not found." });
      return;
    }

    let role = null;
    if (room.host && room.host.token === reconnectToken) {
      role = "host";
    } else if (room.guest && room.guest.token === reconnectToken) {
      role = "guest";
    }

    if (!role) {
      safeReply(callback, { ok: false, error: "Reconnect token invalid." });
      return;
    }

    room[role].id = socket.id;
    room[role].connected = true;
    room[role].disconnectAt = null;
    clearDisconnectTimer(room, role);

    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    socket.data.role = role;

    if (room.phase === "paused" && areBothConnected(room)) {
      room.phase = room.pausedPhase || "lobby";
      room.pausedPhase = null;
      room.statusText = `${room[role].name} reconnected. Game resumed.`;
    } else if (room.phase === "paused") {
      room.statusText = `${room[role].name} reconnected. Waiting for opponent.`;
    }

    safeReply(callback, { ok: true, code: roomCode, role, name: room[role].name });
    emitRoomUpdate(roomCode);
  });

  socket.on("game:set-secret", ({ secretNumber }, callback) => {
    const roomCode = socket.data.roomCode;
    const room = rooms.get(roomCode);
    if (!room) {
      safeReply(callback, { ok: false, error: "Room not found." });
      return;
    }

    const role = getRole(room, socket.id);
    if (!role) {
      safeReply(callback, { ok: false, error: "You are not part of this room." });
      return;
    }

    if (room.phase !== "setting-secrets") {
      safeReply(callback, { ok: false, error: "Secret numbers are already locked." });
      return;
    }

    const num = Number(secretNumber);
    if (!Number.isInteger(num) || num < 1 || num > room.rangeMax) {
      safeReply(callback, { ok: false, error: `Secret number must be an integer between 1 and ${room.rangeMax}.` });
      return;
    }

    room.secrets[role] = num;
    room.privateHints[role] = "Your secret is set.";

    if (room.secrets.host !== null && room.secrets.guest !== null) {
      room.phase = "guessing";
      room.round = 1;
      room.currentTurn = room.nextStarter;
      room.nextStarter = room.nextStarter === "host" ? "guest" : "host";
      room.statusText = `${room[room.currentTurn].name} starts first. Take turns guessing each other's number.`;
      room.privateHints.host = room.currentTurn === "host" ? "Both secrets are locked. It is your turn to guess." : "Both secrets are locked. Wait for your turn.";
      room.privateHints.guest = room.currentTurn === "guest" ? "Both secrets are locked. It is your turn to guess." : "Both secrets are locked. Wait for your turn.";
    } else {
      room.statusText = "Waiting for both players to set secret numbers.";
    }

    safeReply(callback, { ok: true });
    emitRoomUpdate(roomCode);
  });

  socket.on("game:submit-guess", ({ guess }, callback) => {
    const roomCode = socket.data.roomCode;
    const room = rooms.get(roomCode);
    if (!room) {
      safeReply(callback, { ok: false, error: "Room not found." });
      return;
    }

    const role = getRole(room, socket.id);
    if (!role) {
      safeReply(callback, { ok: false, error: "You are not part of this room." });
      return;
    }

    if (room.phase !== "guessing") {
      safeReply(callback, { ok: false, error: "Game is not in guessing phase." });
      return;
    }

    if (room.currentTurn !== role) {
      safeReply(callback, { ok: false, error: "Wait for your turn." });
      return;
    }

    const num = Number(guess);
    if (!Number.isInteger(num) || num < 1 || num > room.rangeMax) {
      safeReply(callback, { ok: false, error: `Guess must be an integer between 1 and ${room.rangeMax}.` });
      return;
    }

    evaluateTurnGuess(room, role, num);

    safeReply(callback, { ok: true });
    emitRoomUpdate(roomCode);
  });

  socket.on("game:vote-rematch", (_payload, callback) => {
    const roomCode = socket.data.roomCode;
    const room = rooms.get(roomCode);
    if (!room) {
      safeReply(callback, { ok: false, error: "Room not found." });
      return;
    }

    const role = getRole(room, socket.id);
    if (!role) {
      safeReply(callback, { ok: false, error: "You are not part of this room." });
      return;
    }

    if (room.phase !== "finished" && room.phase !== "series-finished") {
      safeReply(callback, { ok: false, error: "Rematch vote is only available after game end." });
      return;
    }

    room.rematchVotes[role] = true;
    const otherRole = role === "host" ? "guest" : "host";

    if (room.rematchVotes[otherRole]) {
      const resetScore = room.phase === "series-finished";
      resetForNewGame(room, resetScore);
      safeReply(callback, { ok: true, rematchStarted: true });
    } else {
      room.statusText = `${room[role].name} voted rematch. Waiting for ${room[otherRole].name}.`;
      safeReply(callback, { ok: true, rematchStarted: false });
    }

    emitRoomUpdate(roomCode);
  });

  socket.on("disconnect", () => {
    const roomCode = socket.data.roomCode;
    const room = rooms.get(roomCode);
    if (!room) return;

    const role = socket.data.role || getRole(room, socket.id);
    if (!role) return;

    room[role].connected = false;
    room[role].disconnectAt = Date.now();
    clearDisconnectTimer(room, role);
    room.disconnectTimers[role] = setTimeout(() => handleDisconnectTimeout(roomCode, role), RECONNECT_GRACE_MS);

    if (room.phase !== "paused") {
      room.pausedPhase = room.phase;
      room.phase = "paused";
    }

    room.statusText = `${room[role].name} disconnected. Waiting up to 60s to reconnect.`;
    emitRoomUpdate(roomCode);
  });
});

function getLanUrls(port) {
  const interfaces = os.networkInterfaces();
  const urls = [];

  Object.values(interfaces).forEach((entries) => {
    if (!entries) return;
    entries.forEach((entry) => {
      if (entry.family === "IPv4" && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    });
  });

  return urls;
}

app.get("/network-info", (_req, res) => {
  res.json({
    localhostUrl: `http://localhost:${PORT}`,
    lanUrls: getLanUrls(PORT),
  });
});

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

server.listen(PORT, HOST, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  const lanUrls = getLanUrls(PORT);
  if (lanUrls.length > 0) {
    console.log("Open on phone using one of these URLs:");
    lanUrls.forEach((url) => console.log(`- ${url}`));
  }
});
