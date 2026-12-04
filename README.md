t add .
# Offline Minecraft Explore Bot

A lightweight Node.js (Mineflayer) offline-mode bot that:
- Reads `MC_HOST`, `MC_PORT`, `MC_USERNAME`, and `MC_VERSION` from `.env` in local development **or** directly from injected environment variables in production (Docker, Railway, Pterodactyl, PM2, systemd).
- Logs in with an **offline account** (username only).
- **Walks around** naturally in Survival/Adventure/Creative (with stuck-detection + jumping), and **flies/explores** around in **Spectator mode**.
- **Auto-respawns** on death.
- **Auto-reconnects within 30s** (default 15s, capped at 28s) on disconnect or kick.
- Includes a `tick_end` packet wrapper so it doesn't get kicked by **Minecraft 26.3**'s `Invalid move player packet received` check.

## Quick Start

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and edit your server & username:
   ```bash
   cp .env.example .env
   ```
3. Run:
   ```bash
   npm start
   ```

## Connecting to Minecraft 26.3

Mineflayer's latest npm release (`4.39.0`) supports up to protocol **26.1** (native 26.3 support is still in progress upstream). To join a **26.3** server:
1. Either have **ViaVersion + ViaBackwards** on the server, **or** run **ViaProxy** locally:
   ```bash
   java -jar ViaProxy.jar cli --target-address your.server.ip:25565 --target-version 26.3
   ```
   and point `.env` at `MC_HOST=localhost`, `MC_PORT=25568`, `MC_VERSION=26.1`.
2. Keep `MC_VERSION=26.1` in `.env` — the built-in `tick_end` patch in `index.js` prevents 26.3 servers from kicking the bot for movement packets.

## Production Deployment

In production, you do **not** need a `.env` file—just pass `MC_HOST`, `MC_PORT`, `MC_USERNAME`, and `MC_VERSION` as environment variables (e.g., via Docker, PM2, or your host's dashboard).
