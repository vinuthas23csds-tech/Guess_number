const socket = io();

const lobbyCard = document.getElementById("lobbyCard");
const gameCard = document.getElementById("gameCard");

const nameInput = document.getElementById("nameInput");
const roomCodeInput = document.getElementById("roomCodeInput");
const rangeSelect = document.getElementById("rangeSelect");

const createBtn = document.getElementById("createBtn");
const joinBtn = document.getElementById("joinBtn");
const setSecretBtn = document.getElementById("setSecretBtn");
const guessBtn = document.getElementById("guessBtn");
const rematchBtn = document.getElementById("rematchBtn");

const secretInput = document.getElementById("secretInput");
const guessInput = document.getElementById("guessInput");

const roomCodeLabel = document.getElementById("roomCodeLabel");
const playersLabel = document.getElementById("playersLabel");
const youLabel = document.getElementById("youLabel");
const connectionLabel = document.getElementById("connectionLabel");
const scoreLabel = document.getElementById("scoreLabel");
const rangeLabel = document.getElementById("rangeLabel");
const turnBadge = document.getElementById("turnBadge");
const statusLabel = document.getElementById("statusLabel");
const secretRangeLabel = document.getElementById("secretRangeLabel");
const guessRangeLabel = document.getElementById("guessRangeLabel");
const roundLabel = document.getElementById("roundLabel");
const yourAttemptsLabel = document.getElementById("yourAttemptsLabel");
const oppAttemptsLabel = document.getElementById("oppAttemptsLabel");
const privateHintLabel = document.getElementById("privateHintLabel");
const rematchPanel = document.getElementById("rematchPanel");
const rematchVotesLabel = document.getElementById("rematchVotesLabel");

const secretPanel = document.getElementById("secretPanel");
const guessPanel = document.getElementById("guessPanel");
const qrCanvas = document.getElementById("qrCanvas");
const qrUrlText = document.getElementById("qrUrlText");

const SESSION_KEY = "guess-room-session";
const APP_BUILD = "2026-03-16-b";
const APP_BUILD_KEY = "guess-app-build";
const SOUND_VOLUME = 0.8;

let audioContext = null;
let previousPhase = null;
let isInRoom = false;

async function clearPwaCache() {
  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((reg) => reg.unregister()));
  }

  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  }
}

async function handleAppBuildRefresh() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("reset") === "1") {
    await clearPwaCache();
    params.delete("reset");
    const nextQuery = params.toString();
    const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`;
    window.location.replace(nextUrl);
    return true;
  }

  const lastBuild = localStorage.getItem(APP_BUILD_KEY);
  if (lastBuild !== APP_BUILD) {
    localStorage.setItem(APP_BUILD_KEY, APP_BUILD);
    await clearPwaCache();
  }

  return false;
}

function removeLegacySoundUi() {
  const soundBlock = document.querySelector(".sound-settings");
  if (soundBlock) {
    soundBlock.remove();
  }

  [
    "soundThemeSelect",
    "winSoundInput",
    "lossSoundInput",
    "soundVolumeInput",
    "testWinSoundBtn",
    "testLossSoundBtn",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.remove();
    }
  });
}

removeLegacySoundUi();

function saveSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_error) {
    return null;
  }
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

function ensureAudioContext() {
  if (!audioContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    audioContext = new AudioContextClass();
  }

  if (audioContext.state === "suspended") {
    audioContext.resume();
  }

  return audioContext;
}

function playTone(frequency, durationSec, startAt, type = "sine", gainLevel = 0.07) {
  const ctx = ensureAudioContext();
  if (!ctx) return;

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(frequency, startAt);
  gain.gain.setValueAtTime(0.001, startAt);
  gain.gain.exponentialRampToValueAtTime(gainLevel * SOUND_VOLUME, startAt + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.001, startAt + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + durationSec);
}

function playWinSound() {
  const ctx = ensureAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime + 0.01;
  playTone(523.25, 0.16, now, "triangle", 0.09);
  playTone(659.25, 0.16, now + 0.17, "triangle", 0.09);
  playTone(783.99, 0.2, now + 0.34, "triangle", 0.09);
}

function playLossSound() {
  const ctx = ensureAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime + 0.01;
  playTone(392, 0.18, now, "sawtooth", 0.06);
  playTone(329.63, 0.18, now + 0.17, "sawtooth", 0.06);
  playTone(261.63, 0.22, now + 0.34, "sawtooth", 0.06);
}

function getPlayerName() {
  const value = nameInput.value.trim();
  return value || "Player";
}

function enterRoomUI() {
  lobbyCard.classList.add("hidden");
  gameCard.classList.remove("hidden");
}

function showError(message) {
  alert(message);
}

async function renderPhoneQrCode() {
  const fallbackUrl = window.location.href;
  let targetUrl = fallbackUrl;

  try {
    const response = await fetch("/network-info");
    if (response.ok) {
      const data = await response.json();
      if (Array.isArray(data.lanUrls) && data.lanUrls.length > 0) {
        targetUrl = data.lanUrls[0];
      }
    }
  } catch (_error) {
    // Ignore and use fallback URL.
  }

  if (qrUrlText) {
    qrUrlText.textContent = targetUrl;
  }

  if (window.QRCode && qrCanvas) {
    QRCode.toCanvas(qrCanvas, targetUrl, {
      width: 160,
      margin: 1,
      color: {
        dark: "#0f172a",
        light: "#ffffff",
      },
    });
  }
}

function tryAutoReconnect() {
  const session = loadSession();
  if (!session || isInRoom) return;

  socket.emit("room:reconnect", { code: session.code, token: session.token }, (res) => {
    if (!res || !res.ok) {
      clearSession();
      return;
    }

    isInRoom = true;
    nameInput.value = res.name || nameInput.value;
    enterRoomUI();
  });
}

socket.on("connect", () => {
  tryAutoReconnect();
});

socket.on("connect_error", () => {
  statusLabel.textContent = "Cannot connect to server. Start server with npm start and open http://localhost:3000.";
});

socket.on("disconnect", () => {
  isInRoom = false;
  statusLabel.textContent = "Disconnected from server. Reconnecting...";
});

function updateUI(state) {
  const roleText = state.role === "host" ? "Player 1" : state.role === "guest" ? "Player 2" : "Viewer";
  const turnText = state.turn === "host" ? "Player 1" : state.turn === "guest" ? "Player 2" : "-";
  const maxRange = Number(state.rangeMax) || 100;
  const scoreHost = Number(state.score?.host || 0);
  const scoreGuest = Number(state.score?.guest || 0);
  const bestOf = Number(state.bestOf || 3);

  roomCodeLabel.textContent = state.code;
  playersLabel.textContent = `Player 1: ${state.players.host} | Player 2: ${state.players.guest || "Waiting..."}`;
  youLabel.textContent = `You are: ${roleText}`;
  connectionLabel.textContent = `Connection: You ${state.you?.connected ? "online" : "offline"} | Opponent ${state.opponent?.connected ? "online" : "offline"}`;
  scoreLabel.textContent = `${scoreHost} - ${scoreGuest} (Best of ${bestOf})`;
  rangeLabel.textContent = String(maxRange);
  statusLabel.textContent = state.statusText || "Waiting in lobby.";

  secretRangeLabel.textContent = `Set secret number (1-${maxRange})`;
  guessRangeLabel.textContent = `Enter your guess (1-${maxRange})`;
  secretInput.max = String(maxRange);
  guessInput.max = String(maxRange);

  turnBadge.className = "turn-badge";
  if (state.phase === "series-finished") {
    turnBadge.textContent = "Series Over";
    turnBadge.classList.add("turn-finished");
  } else if (state.phase === "finished") {
    turnBadge.textContent = "Round Over";
    turnBadge.classList.add("turn-finished");
  } else if (state.phase === "paused") {
    turnBadge.textContent = "Paused";
    turnBadge.classList.add("turn-waiting");
  } else if (state.phase !== "guessing") {
    turnBadge.textContent = "Waiting Phase";
    turnBadge.classList.add("turn-waiting");
  } else if (state.yourTurn) {
    turnBadge.textContent = "Your Turn";
    turnBadge.classList.add("turn-you");
  } else {
    turnBadge.textContent = `${turnText}'s Turn`;
    turnBadge.classList.add("turn-opponent");
  }

  roundLabel.textContent = String(state.round || 1);
  yourAttemptsLabel.textContent = String(state.you?.attempts ?? 0);
  oppAttemptsLabel.textContent = String(state.opponent?.attempts ?? 0);
  privateHintLabel.textContent = state.privateHint || "";

  secretPanel.classList.toggle("hidden", !state.canSetSecret);
  guessPanel.classList.toggle("hidden", state.phase !== "guessing");
  rematchPanel.classList.toggle("hidden", !state.canVoteRematch);

  const yourVote = !!state.you?.rematchVoted;
  const oppVote = !!state.opponent?.rematchVoted;
  rematchBtn.disabled = !state.canVoteRematch || yourVote;
  rematchVotesLabel.textContent = `You: ${yourVote ? "voted" : "waiting"} | Opponent: ${oppVote ? "voted" : "waiting"}`;

  setSecretBtn.disabled = !state.canSetSecret;
  guessBtn.disabled = !state.canGuess;

  const endedNow = (state.phase === "finished" || state.phase === "series-finished") && previousPhase !== "finished" && previousPhase !== "series-finished";
  if (endedNow) {
    const won = (state.privateHint || "").includes("correct!");
    if (won) {
      playWinSound();
    } else {
      playLossSound();
    }
  }

  previousPhase = state.phase;
}

createBtn.addEventListener("click", () => {
  ensureAudioContext();
  socket.emit("room:create", { name: getPlayerName(), rangeMax: Number(rangeSelect.value) }, (res) => {
    if (!res.ok) {
      showError(res.error || "Failed to create room.");
      return;
    }

    saveSession({ code: res.code, token: res.reconnectToken, role: res.role, name: res.name });
    isInRoom = true;
    enterRoomUI();
  });
});

joinBtn.addEventListener("click", () => {
  ensureAudioContext();
  const code = roomCodeInput.value.trim().toUpperCase();
  if (!code) {
    showError("Enter room code.");
    return;
  }

  socket.emit("room:join", { code, name: getPlayerName() }, (res) => {
    if (!res.ok) {
      showError(res.error || "Failed to join room.");
      return;
    }

    saveSession({ code: res.code, token: res.reconnectToken, role: res.role, name: res.name });
    isInRoom = true;
    enterRoomUI();
  });
});

setSecretBtn.addEventListener("click", () => {
  ensureAudioContext();
  socket.emit("game:set-secret", { secretNumber: Number(secretInput.value) }, (res) => {
    if (!res.ok) {
      showError(res.error || "Could not set secret.");
      return;
    }

    secretInput.value = "";
  });
});

guessBtn.addEventListener("click", () => {
  ensureAudioContext();
  socket.emit("game:submit-guess", { guess: Number(guessInput.value) }, (res) => {
    if (!res.ok) {
      showError(res.error || "Could not submit guess.");
      return;
    }

    guessInput.value = "";
  });
});

rematchBtn.addEventListener("click", () => {
  socket.emit("game:vote-rematch", {}, (res) => {
    if (!res.ok) {
      showError(res.error || "Could not submit rematch vote.");
    }
  });
});

socket.on("room:update", (state) => {
  isInRoom = true;
  enterRoomUI();
  updateUI(state);
});

socket.on("game:ended", ({ message }) => {
  clearSession();
  showError(message || "Room closed.");
  location.reload();
});

handleAppBuildRefresh().then((reloaded) => {
  if (reloaded) return;

  renderPhoneQrCode();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/service-worker.js").catch(() => {
        // Ignore registration failures in unsupported/private modes.
      });
    });
  }
});
