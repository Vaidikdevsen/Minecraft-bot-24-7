'use strict';

// Loads .env if present (local/dev). In production (Docker, Railway, systemd, etc.),
// injected environment variables are used automatically without needing a .env file.
require('dotenv').config();

const mineflayer = require('mineflayer');
const { Vec3 } = require('vec3');

const HOST = (process.env.MC_HOST || '').trim();
const PORT = Number(process.env.MC_PORT || 25565);
const USERNAME = (process.env.MC_USERNAME || '').trim();
const RAW_VERSION = (process.env.MC_VERSION || '26.1').trim();
const VERSION = RAW_VERSION.toLowerCase() === 'auto' ? false : RAW_VERSION;

// Keep reconnect delay strictly under 30s (1s..28s)
const RECONNECT_DELAY_MS = Math.min(
  Math.max(Number(process.env.RECONNECT_DELAY_MS) || 15000, 1000),
  28000
);

const SPECTATOR_RADIUS = Number(process.env.SPECTATOR_RADIUS) || 80;
const WALK_MIN_MS = Number(process.env.WALK_MIN_MS) || 2500;
const WALK_MAX_MS = Number(process.env.WALK_MAX_MS) || 7000;
const PAUSE_MIN_MS = Number(process.env.PAUSE_MIN_MS) || 1200;
const PAUSE_MAX_MS = Number(process.env.PAUSE_MAX_MS) || 4000;

if (!HOST || !USERNAME) {
  console.error(
    '[Config Error] MC_HOST and MC_USERNAME must be set in .env or environment variables.'
  );
  process.exit(1);
}

let activeBot = null;
let reconnectTimer = null;
let shuttingDown = false;
let loopToken = 0;

function randBetween(min, max) {
  return min + Math.random() * (max - min);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/**
 * Minecraft 26.3 servers enforce one position packet per client tick and kick
 * clients with "Invalid move player packet received" unless client_tick_end
 * is sent. This wrapper ensures tick_end is sent after movement writes.
 */
function attachTickEndPatch(bot) {
  if (!bot._client || typeof bot._client.write !== 'function') return;
  const origWrite = bot._client.write.bind(bot._client);
  let sentTickEndThisWrite = false;

  bot._client.write = (name, packet) => {
    const result = origWrite(name, packet);
    if (
      !sentTickEndThisWrite &&
      (name === 'position' ||
        name === 'position_look' ||
        name === 'look' ||
        name === 'flying')
    ) {
      sentTickEndThisWrite = true;
      try {
        origWrite('tick_end', {});
      } catch (_) {
        // Ignore on pre-1.21.2 protocols where tick_end does not exist
      } finally {
        sentTickEndThisWrite = false;
      }
    }
    return result;
  };
}

function stopControls(bot) {
  if (!bot) return;
  try {
    bot.clearControlStates();
  } catch (_) {}
}

function isSpectator(bot) {
  return bot?.game?.gameMode === 'spectator';
}

async function exploreSpectator(bot, token) {
  const pos = bot.entity?.position;
  if (!pos) return;

  const angle = Math.random() * Math.PI * 2;
  const dist = randBetween(20, SPECTATOR_RADIUS);
  const targetX = pos.x + Math.cos(angle) * dist;
  const targetZ = pos.z + Math.sin(angle) * dist;
  const targetY = Math.max(-40, Math.min(200, pos.y + randBetween(-15, 20)));
  const target = new Vec3(targetX, targetY, targetZ);

  try {
    await bot.lookAt(target, true);
  } catch (_) {}

  if (token !== loopToken || shuttingDown) return;

  // Race flyTo against a timeout so we never stall on a distant target
  const flyPromise = bot.creative.flyTo(target).catch(() => {});
  const timeoutPromise = sleep(12000);
  await Promise.race([flyPromise, timeoutPromise]);
}

async function walkAround(bot, token) {
  const yaw = Math.random() * Math.PI * 2 - Math.PI;
  const pitch = randBetween(-0.2, 0.2);

  try {
    await bot.look(yaw, pitch, false);
  } catch (_) {}

  if (token !== loopToken || shuttingDown || isSpectator(bot)) return;

  bot.setControlState('forward', true);
  bot.setControlState('sprint', Math.random() < 0.25);

  const walkMs = randBetween(WALK_MIN_MS, WALK_MAX_MS);
  const startedAt = Date.now();
  let lastPos = bot.entity?.position?.clone();
  let stuckTicks = 0;

  while (Date.now() - startedAt < walkMs) {
    if (token !== loopToken || shuttingDown || isSpectator(bot)) break;
    await sleep(400);

    const curPos = bot.entity?.position;
    if (curPos && lastPos) {
      const movedSq =
        (curPos.x - lastPos.x) ** 2 + (curPos.z - lastPos.z) ** 2;
      if (movedSq < 0.04) {
        stuckTicks++;
        bot.setControlState('jump', true);
        if (stuckTicks >= 3) {
          // Blocked by a wall/cliff — break early and pick a new direction
          break;
        }
      } else {
        stuckTicks = 0;
        bot.setControlState('jump', false);
      }
      lastPos = curPos.clone();
    }
  }

  stopControls(bot);
}

async function startBehaviorLoop(bot) {
  const token = ++loopToken;
  log(`Behavior loop started (gamemode: ${bot.game?.gameMode || 'unknown'}).`);

  while (token === loopToken && !shuttingDown && bot === activeBot) {
    try {
      if (!bot.entity) {
        await sleep(500);
        continue;
      }

      if (isSpectator(bot)) {
        await exploreSpectator(bot, token);
      } else {
        await walkAround(bot, token);
      }

      if (token !== loopToken || shuttingDown) break;
      await sleep(randBetween(PAUSE_MIN_MS, PAUSE_MAX_MS));
    } catch (err) {
      log(`Movement loop warning: ${err.message}`);
      stopControls(bot);
      await sleep(1500);
    }
  }
}

function scheduleReconnect(reason) {
  if (shuttingDown || reconnectTimer) return;

  loopToken++;
  if (activeBot) {
    activeBot.removeAllListeners();
    activeBot = null;
  }

  log(`Disconnected (${reason}). Reconnecting in ${RECONNECT_DELAY_MS / 1000}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBot();
  }, RECONNECT_DELAY_MS);
}

function connectBot() {
  if (shuttingDown) return;

  log(
    `Connecting to ${HOST}:${PORT} as "${USERNAME}" (offline, version: ${
      VERSION === false ? 'auto' : VERSION
    })...`
  );

  const bot = mineflayer.createBot({
    host: HOST,
    port: PORT,
    username: USERNAME,
    auth: 'offline',
    version: VERSION,
    checkTimeoutInterval: 30000,
  });

  activeBot = bot;
  attachTickEndPatch(bot);

  bot.once('spawn', () => {
    log(`Spawned in ${HOST}:${PORT} (gamemode: ${bot.game?.gameMode}).`);
    startBehaviorLoop(bot);
  });

  bot.on('game', () => {
    log(`Gamemode updated: ${bot.game?.gameMode}`);
    stopControls(bot);
  });

  bot.on('death', () => {
    log('Bot died! Respawning...');
    stopControls(bot);
    setTimeout(() => {
      if (bot === activeBot && !shuttingDown) {
        try {
          bot.respawn();
        } catch (err) {
          log(`Respawn error: ${err.message}`);
        }
      }
    }, 1000);
  });

  bot.on('kicked', (reason) => {
    scheduleReconnect(`kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`);
  });

  bot.on('error', (err) => {
    log(`Socket/protocol error: ${err.message}`);
  });

  bot.on('end', (reason) => {
    scheduleReconnect(reason || 'connection ended');
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  loopToken++;
  log(`Received ${signal}, shutting down cleanly...`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeBot) {
    stopControls(activeBot);
    try {
      activeBot.quit();
    } catch (_) {}
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

connectBot();
