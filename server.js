import express from 'express';
import fs from 'fs';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*' }
});

app.use(express.static(__dirname));

const players = new Map(); // socketId -> state
const belowFloorSince = new Map(); // socketId -> timestamp when player dropped under the arena floor
const DATA_DIR = path.join(__dirname, 'data');
const ACCOUNTS_PATH = path.join(DATA_DIR, 'accounts.json');
const DEFAULT_MINIMAP_RANGE = 36;
const MIN_MINIMAP_RANGE = 6;
const MAX_MINIMAP_RANGE = 120;
let targetBox = {
  position: { x: 4, y: 1, z: -4 },
  velocity: { x: 0, y: 0, z: 0 },
  health: 100,
  hitCooldown: 0
};
const TICK = 1000 / 60;
const MAX_HEALTH = 100;
const FLOOR_Y = 0;
const BELOW_FLOOR_KILL_DELAY_MS = 2000;
const WORLD_SPAWN = { x: 0, y: 0, z: 0 };

function clamp(v, min, max) {
  return Math.min(Math.max(v, min), max);
}

function createDefaultBindings() {
  return {
    forward: { key: 'KeyW' },
    back: { key: 'KeyS' },
    left: { key: 'KeyA' },
    right: { key: 'KeyD' },
    jump: { key: 'Space' },
    parry: { key: 'KeyF' },
    dash: { key: 'KeyE' },
    grapple: { key: 'ShiftLeft' },
    heavyOrBasic: { mouse: 0 },
    castSpell: { mouse: 1 },
    spellOverlay: { mouse: 2 },
    toggleCamera: { key: 'F5' },
    openChat: { key: 'KeyT' },
    playerList: { key: 'Tab' },
  };
}

function createDefaultSpellSlots() {
  return { north: 'phantomDash', east: null, south: null, west: null };
}

function createDefaultPlayerSettings() {
  return {
    bindings: createDefaultBindings(),
    spellSlots: createDefaultSpellSlots(),
    minimapRange: DEFAULT_MINIMAP_RANGE,
    debugOverlayEnabled: false
  };
}

function sanitizeBindingMapping(mapping, fallback) {
  if (mapping && typeof mapping.key === 'string' && mapping.key) {
    return { key: mapping.key };
  }
  if (mapping && Number.isInteger(mapping.mouse)) {
    return { mouse: mapping.mouse };
  }
  return { ...fallback };
}

function sanitizeBindings(bindings, fallbackBindings = createDefaultBindings()) {
  const next = {};
  Object.entries(fallbackBindings).forEach(([action, fallback]) => {
    next[action] = sanitizeBindingMapping(bindings?.[action], fallback);
  });
  return next;
}

function sanitizeSpellSlots(spellSlots, fallbackSlots = createDefaultSpellSlots()) {
  const validSpells = new Set(['phantomDash']);
  const next = {};
  Object.entries(fallbackSlots).forEach(([slot, fallback]) => {
    const candidate = spellSlots?.[slot];
    next[slot] = typeof candidate === 'string' && validSpells.has(candidate)
      ? candidate
      : (typeof fallback === 'string' && validSpells.has(fallback) ? fallback : null);
  });
  return next;
}

function sanitizePlayerSettings(settings) {
  return {
    bindings: sanitizeBindings(settings?.bindings),
    spellSlots: sanitizeSpellSlots(settings?.spellSlots),
    minimapRange: clamp(Number(settings?.minimapRange) || DEFAULT_MINIMAP_RANGE, MIN_MINIMAP_RANGE, MAX_MINIMAP_RANGE),
    debugOverlayEnabled: !!settings?.debugOverlayEnabled
  };
}

function loadUserAccounts() {
  try {
    if (!fs.existsSync(ACCOUNTS_PATH)) {
      return new Map();
    }
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8'));
    const users = parsed?.users;
    if (!users || typeof users !== 'object') {
      return new Map();
    }
    return new Map(
      Object.entries(users).flatMap(([accountName, account]) => {
        if (!account || typeof account !== 'object') return [];
        if (typeof account.salt !== 'string' || typeof account.hash !== 'string') return [];
        return [[accountName, {
          salt: account.salt,
          hash: account.hash,
          settings: sanitizePlayerSettings(account.settings)
        }]];
      })
    );
  } catch (error) {
    console.error('Failed to load account data:', error);
    return new Map();
  }
}

function persistUserAccounts() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const users = Object.fromEntries(
      Array.from(userAccounts.entries(), ([accountName, account]) => [accountName, {
        salt: account.salt,
        hash: account.hash,
        settings: sanitizePlayerSettings(account.settings)
      }])
    );
    fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify({ users }, null, 2));
  } catch (error) {
    console.error('Failed to persist account data:', error);
  }
}

const userAccounts = loadUserAccounts(); // username -> { salt, hash, settings }

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

io.on('connection', (socket) => {
  let authenticated = false;
  let username = null;

  socket.on('login', ({ username: rawName, password }) => {
    if (authenticated) return;
    if (typeof rawName !== 'string' || typeof password !== 'string') {
      socket.emit('login-result', { success: false, message: 'Invalid credentials.' });
      return;
    }
    const cleanName = rawName.trim().slice(0, 18);
    if (!cleanName.length) {
      socket.emit('login-result', { success: false, message: 'Username required.' });
      return;
    }
    if (password.length < 3) {
      socket.emit('login-result', { success: false, message: 'Password too short.' });
      return;
    }

    const existing = userAccounts.get(cleanName);
    let salt = existing?.salt;
    if (!salt) {
      salt = crypto.randomBytes(16).toString('hex');
    }
    const hashed = hashPassword(password, salt);

    if (existing && existing.hash !== hashed) {
      socket.emit('login-result', { success: false, message: 'Incorrect password.' });
      return;
    }

    if (!existing) {
      userAccounts.set(cleanName, {
        salt,
        hash: hashed,
        settings: createDefaultPlayerSettings()
      });
      persistUserAccounts();
    } else {
      const sanitizedSettings = sanitizePlayerSettings(existing.settings);
      if (JSON.stringify(existing.settings) !== JSON.stringify(sanitizedSettings)) {
        userAccounts.set(cleanName, { ...existing, settings: sanitizedSettings });
        persistUserAccounts();
      }
    }

    const account = userAccounts.get(cleanName);
    const settings = sanitizePlayerSettings(account?.settings);

    for (const state of players.values()) {
      if (state.name === cleanName) {
        socket.emit('login-result', { success: false, message: 'That name is already in use.' });
        return;
      }
    }

    authenticated = true;
    username = cleanName;

    const spawn = {
      id: socket.id,
      name: username,
      position: { ...WORLD_SPAWN },
      orientation: 0,
      velocity: { x: 0, y: 0, z: 0 },
      health: MAX_HEALTH,
      hitstun: 0
    };
    players.set(socket.id, spawn);
    belowFloorSince.delete(socket.id);

    socket.emit('login-result', {
      success: true,
      serverTime: Date.now(),
      player: spawn,
      players: Object.fromEntries(players),
      targetBox,
      settings
    });
    socket.broadcast.emit('player-joined', spawn);
    io.emit('system', { type: 'join', player: { id: socket.id, name: username }, text: `${username} joined the arena` });
  });

  socket.on('save-settings', (settings) => {
    if (!authenticated || !username) return;
    const account = userAccounts.get(username);
    if (!account) return;
    userAccounts.set(username, {
      ...account,
      settings: sanitizePlayerSettings(settings)
    });
    persistUserAccounts();
  });

  socket.on('player-update', (state) => {
    if (!authenticated) return;
    const p = players.get(socket.id);
    if (!p) return;
    const next = { ...p };
    if (state.position) next.position = state.position;
    if (state.velocity) next.velocity = state.velocity;
    if (typeof state.orientation === 'number') next.orientation = state.orientation;
    players.set(socket.id, next);
    updateBelowFloorState(socket.id, next);
  });

  socket.on('attack-hit', ({ attackerId, type, orientation }) => {
    if (!authenticated) return;
    // store orientation so knockback can be computed client-side too
    targetBox.forward = {
      x: Math.sin(orientation),
      y: 0,
      z: Math.cos(orientation)
    };
    applyHit(type);
  });

  socket.on('player-attack', ({ victimId, type, orientation, noVertical }) => {
    if (!authenticated) return;
    if (!victimId || victimId === socket.id) return;
    const victim = players.get(victimId);
    if (!victim || victim.health <= 0) return;
    applyPlayerHit(socket.id, victimId, type, orientation, noVertical);
  });

  socket.on('spell-heal', ({ amount }) => {
    if (!authenticated) return;
    const p = players.get(socket.id);
    if (!p) return;
    // Clamp to avoid cheating; maximum single heal is 30 HP
    const safeAmount = Math.min(Math.max(Number(amount) || 0, 0), 30);
    players.set(socket.id, {
      ...p,
      health: Math.min(MAX_HEALTH, (p.health ?? 0) + safeAmount)
    });
  });

  socket.on('respawn', () => {
    if (!authenticated) return;
    const p = players.get(socket.id);
    if (!p) return;
    const respawned = {
      ...p,
      health: MAX_HEALTH,
      position: { ...WORLD_SPAWN },
      velocity: { x: 0, y: 0, z: 0 }
    };
    players.set(socket.id, respawned);
    belowFloorSince.delete(socket.id);
  });

  socket.on('chat', ({ message }) => {
    if (!authenticated) return;
    io.emit('chat', {
      id: socket.id,
      name: username || 'Anon',
      message: message?.slice(0, 240) || ''
    });
  });

  socket.on('disconnect', () => {
    if (players.has(socket.id)) {
      players.delete(socket.id);
      belowFloorSince.delete(socket.id);
      io.emit('player-left', socket.id);
    }
  });
});

function applyHit(type) {
  if (targetBox.hitCooldown > 0) return;
  let damage = 10;
  let impulse = { x: 0, y: 8, z: -6 };
  switch (type) {
    case 'sprint':
      damage = 25;
      impulse = { x: 0, y: 18, z: -16 };
      break;
    case 'heavy':
      damage = 35;
      impulse = { x: 0, y: 12, z: -10 };
      break;
    case 'grapple':
      damage = Math.round(15 * 0.5);
      impulse = { x: 0, y: 14, z: -6 };
      break;
  }
  const forward = targetBox.forward || { x: 0, y: 0, z: -1 };
  const len = Math.hypot(forward.x, forward.z) || 1;
  const dirX = (forward.x / len) * Math.abs(impulse.z);
  const dirZ = (forward.z / len) * Math.abs(impulse.z);
  targetBox.velocity.x += dirX;
  targetBox.velocity.y += impulse.y;
  targetBox.velocity.z += dirZ;
  targetBox.health = Math.max(0, targetBox.health - damage);
  targetBox.hitCooldown = 0.25;
}

function tickPhysics(dt) {
  // box physics
  targetBox.hitCooldown = Math.max(0, targetBox.hitCooldown - dt);
  targetBox.velocity.y -= 20 * dt;
  targetBox.position.x += targetBox.velocity.x * dt;
  targetBox.position.y += targetBox.velocity.y * dt;
  targetBox.position.z += targetBox.velocity.z * dt;
  if (targetBox.position.y < 0.5) {
    targetBox.position.y = 0.5;
    targetBox.velocity.y = -targetBox.velocity.y * 0.2;
    targetBox.velocity.x *= 0.6;
    targetBox.velocity.z *= 0.6;
  }
  targetBox.velocity.x *= 0.995;
  targetBox.velocity.y *= 0.995;
  targetBox.velocity.z *= 0.995;
}

function applyPlayerHit(attackerId, victimId, type, orientation = 0, noVertical = false) {
  const victim = players.get(victimId);
  if (!victim) return;
  if (victim.health <= 0) return;
  let damage = 15;
  let impulse = { x: 0, y: 10, z: -8 };
  let hitstun = 0.2;
  switch (type) {
    case 'sprint':
      damage = 25;
      impulse = { x: 0, y: 14, z: -14 };
      break;
    case 'heavy':
      damage = 35;
      impulse = { x: 0, y: 12, z: -10 };
      hitstun = 0.45;
      break;
    case 'grapple':
      damage = Math.round(15 * 0.5);
      impulse = { x: 0, y: 12, z: -8 };
      break;
  }
  if (noVertical) impulse.y = 0;
  const newHealth = Math.max(0, (victim.health ?? MAX_HEALTH) - damage);
  const forward = {
    x: Math.sin(orientation || 0),
    z: Math.cos(orientation || 0)
  };
  const len = Math.hypot(forward.x, forward.z) || 1;
  const dirX = (forward.x / len) * Math.abs(impulse.z);
  const dirZ = (forward.z / len) * Math.abs(impulse.z);
  const deltaVel = { x: dirX, y: impulse.y, z: dirZ };
  const nextVel = {
    x: (victim.velocity?.x || 0) + deltaVel.x,
    y: (victim.velocity?.y || 0) + deltaVel.y,
    z: (victim.velocity?.z || 0) + deltaVel.z
  };
  const nextPos = {
    x: victim.position.x + dirX * 0.05,
    y: victim.position.y + 0.05,
    z: victim.position.z + dirZ * 0.05
  };
  const updated = { ...victim, health: newHealth, velocity: nextVel, position: nextPos };
  players.set(victimId, updated);
  updateBelowFloorState(victimId, updated);
  io.to(victimId).emit('player-hit', { health: newHealth, impulse: deltaVel, hitstun });

  if (newHealth <= 0) {
    const killerState = attackerId ? players.get(attackerId) : null;
    const killer = killerState ? { id: attackerId, name: killerState.name } : null;
    broadcastDeath(victimId, {
      killer,
      type: 'kill',
      text: killer ? `${killer.name} eliminated ${victim.name}` : `${victim.name} was defeated`
    });
  }
}

function updateBelowFloorState(playerId, state, now = Date.now()) {
  if (!state || (state.health ?? 0) <= 0) {
    belowFloorSince.delete(playerId);
    return;
  }
  const y = state.position?.y;
  if (typeof y !== 'number') return;
  if (y < FLOOR_Y) {
    if (!belowFloorSince.has(playerId)) {
      belowFloorSince.set(playerId, now);
    }
    return;
  }
  belowFloorSince.delete(playerId);
}

function broadcastDeath(victimId, { killer = null, type = 'kill', text } = {}) {
  const victim = players.get(victimId);
  if (!victim) return;

  const defeated = {
    ...victim,
    health: 0,
    velocity: { x: 0, y: 0, z: 0 }
  };
  players.set(victimId, defeated);
  belowFloorSince.delete(victimId);

  const victimInfo = { id: victimId, name: defeated.name };
  io.emit(type === 'kill' ? 'player-killed' : 'player-died', { killer, victim: victimInfo, type });
  io.emit('system', {
    type,
    killer,
    victim: victimInfo,
    text: text || (killer ? `${killer.name} eliminated ${defeated.name}` : `${defeated.name} was defeated`)
  });
}

function killPlayersBelowFloor(now = Date.now()) {
  for (const [playerId, state] of players.entries()) {
    updateBelowFloorState(playerId, state, now);
    const enteredAt = belowFloorSince.get(playerId);
    if (!enteredAt) continue;
    if (now - enteredAt < BELOW_FLOOR_KILL_DELAY_MS) continue;
    broadcastDeath(playerId, {
      type: 'death',
      text: `${state.name} was claimed by the arena`
    });
  }
}

setInterval(() => {
  tickPhysics(TICK / 1000);
  killPlayersBelowFloor();
  io.emit('world', {
    serverTime: Date.now(),
    players: Object.fromEntries(players),
    targetBox
  });
}, TICK);

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
