// yoryu - server.js (survival update)
// Express serves the static client, WebSocket handles real-time multiplayer,
// day/night cycle, and server-authoritative enemies.
// Run with: npm install && npm start

const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ---------- World generation ----------
const WORLD_W = 240;
const WORLD_H = 60;
const SURFACE_BASE = 26;
// Tile ids: 0 air, 1 dirt, 2 grass, 3 stone, 4 wood, 5 leaves, 6 coal ore, 7 bedrock

function seededRandom(seed) {
  return function () {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
}

function generateWorld(seed) {
  const rand = seededRandom(seed);
  const world = new Uint8Array(WORLD_W * WORLD_H);
  const heights = [];

  for (let x = 0; x < WORLD_W; x++) {
    const h = Math.floor(
      SURFACE_BASE + Math.sin(x * 0.12) * 4 + Math.sin(x * 0.035) * 6 + (rand() - 0.5) * 2
    );
    heights.push(h);
  }

  for (let x = 0; x < WORLD_W; x++) {
    const surface = heights[x];
    for (let y = 0; y < WORLD_H; y++) {
      const idx = y * WORLD_W + x;
      if (y < surface) world[idx] = 0;
      else if (y === surface) world[idx] = 2;
      else if (y < surface + 4) world[idx] = 1;
      else if (y === WORLD_H - 1) world[idx] = 7;
      else world[idx] = rand() < 0.045 ? 6 : 3;
    }
    if (rand() < 0.08 && surface > 3) {
      const trunkH = 3 + Math.floor(rand() * 2);
      for (let t = 1; t <= trunkH; t++) {
        const yy = surface - t;
        if (yy >= 0) world[yy * WORLD_W + x] = 4;
      }
      const topY = surface - trunkH;
      for (let lx = -2; lx <= 2; lx++) {
        for (let ly = -2; ly <= 0; ly++) {
          const wx = x + lx, wy = topY + ly;
          if (wx >= 0 && wx < WORLD_W && wy >= 0 && wy < WORLD_H) {
            const i = wy * WORLD_W + wx;
            if (world[i] === 0) world[i] = 5;
          }
        }
      }
    }
  }
  return { world, heights };
}

const { world, heights } = generateWorld(1337);

// ---------- HTTP ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const players = new Map(); // id -> {ws,id,name,x,y,facing,color,hp}
const COLORS = ['#ff5a5a', '#5ac8ff', '#7dff5a', '#ffd25a', '#c85aff', '#ff9d5a'];
function uid() { return Math.random().toString(36).slice(2, 10); }
function broadcast(msg, exceptId) {
  const data = JSON.stringify(msg);
  for (const p of players.values()) {
    if (p.id === exceptId) continue;
    if (p.ws.readyState === 1) p.ws.send(data);
  }
}

// ---------- Day / Night ----------
const DAY_LENGTH = 120, NIGHT_LENGTH = 80, CYCLE_LENGTH = DAY_LENGTH + NIGHT_LENGTH;
let cycleTime = 0;
function isNight() { return cycleTime >= DAY_LENGTH; }
setInterval(() => { cycleTime = (cycleTime + 0.1) % CYCLE_LENGTH; }, 100);

// ---------- Enemies (server-authoritative) ----------
let enemies = [];
let enemySeq = 0;
const MAX_ENEMIES = 12;
const ENEMY_MAX_HP = 40;
const ENEMY_SPEED = 55; // px/s
const ENEMY_DAMAGE = 8;
const ENEMY_ATTACK_COOLDOWN = 1000;
const attackTimers = new Map();

function surfaceYAt(tx) {
  let ty = 0;
  while (ty < WORLD_H - 1 && world[ty * WORLD_W + tx] === 0) ty++;
  return ty;
}

function spawnEnemy() {
  if (enemies.length >= MAX_ENEMIES || players.size === 0) return;
  const list = Array.from(players.values());
  const p = list[Math.floor(Math.random() * list.length)];
  const dir = Math.random() < 0.5 ? -1 : 1;
  let tx = Math.floor(p.x / 32) + dir * (10 + Math.floor(Math.random() * 8));
  tx = Math.max(1, Math.min(WORLD_W - 2, tx));
  const ty = surfaceYAt(tx);
  enemies.push({ id: 'e' + (enemySeq++), x: tx * 32, y: (ty - 2) * 32, hp: ENEMY_MAX_HP });
}

setInterval(() => {
  if (isNight() && Math.random() < 0.35) spawnEnemy();
  if (!isNight() && enemies.length > 0 && Math.random() < 0.15) enemies.shift();
}, 1000);

setInterval(() => {
  const now = Date.now();
  for (const en of enemies) {
    let nearest = null, nd = Infinity;
    for (const p of players.values()) {
      const d = Math.hypot(p.x - en.x, p.y - en.y);
      if (d < nd) { nd = d; nearest = p; }
    }
    if (nearest && nd < 480) {
      const dir = nearest.x > en.x ? 1 : -1;
      en.x += dir * ENEMY_SPEED * 0.1;
      if (nd < 34) {
        const key = en.id + '_' + nearest.id;
        const last = attackTimers.get(key) || 0;
        if (now - last > ENEMY_ATTACK_COOLDOWN) {
          attackTimers.set(key, now);
          nearest.hp = Math.max(0, (nearest.hp ?? 100) - ENEMY_DAMAGE);
          if (nearest.ws.readyState === 1) nearest.ws.send(JSON.stringify({ type: 'health', hp: nearest.hp }));
          if (nearest.hp === 0) {
            nearest.hp = 100;
            nearest.x = Math.floor(WORLD_W / 2) * 32;
            nearest.y = (surfaceYAt(Math.floor(WORLD_W / 2)) - 3) * 32;
            if (nearest.ws.readyState === 1) {
              nearest.ws.send(JSON.stringify({ type: 'respawn', x: nearest.x, y: nearest.y, hp: 100 }));
            }
          }
        }
      }
    }
  }
  enemies = enemies.filter(e => e.hp > 0);
  broadcast({
    type: 'enemies',
    enemies: enemies.map(e => ({ id: e.id, x: e.x, y: e.y, hp: e.hp })),
    time: cycleTime / CYCLE_LENGTH,
    isNight: isNight(),
  }, null);
}, 100);

// ---------- WebSocket ----------
wss.on('connection', (ws) => {
  const id = uid();
  const spawnX = Math.floor(WORLD_W / 2);
  const spawnY = Math.max(0, surfaceYAt(spawnX) - 3);
  const color = COLORS[Math.floor(Math.random() * COLORS.length)];
  const me = { ws, id, name: 'Player', x: spawnX * 32, y: spawnY * 32, facing: 1, color, hp: 100 };
  players.set(id, me);

  ws.send(JSON.stringify({
    type: 'init', id, worldW: WORLD_W, worldH: WORLD_H, world: Array.from(world), hp: me.hp,
    players: Array.from(players.values()).filter(p => p.id !== id)
      .map(p => ({ id: p.id, name: p.name, x: p.x, y: p.y, facing: p.facing, color: p.color })),
  }));

  broadcast({ type: 'playerJoin', player: { id, name: me.name, x: me.x, y: me.y, facing: me.facing, color } }, id);

  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'move') {
      me.x = msg.x; me.y = msg.y; me.facing = msg.facing;
      broadcast({ type: 'move', id, x: me.x, y: me.y, facing: me.facing }, id);
    } else if (msg.type === 'name') {
      me.name = String(msg.name || 'Player').slice(0, 16);
      broadcast({ type: 'name', id, name: me.name }, id);
    } else if (msg.type === 'block') {
      const { idx, tile } = msg;
      if (Number.isInteger(idx) && idx >= 0 && idx < world.length && tile >= 0 && tile <= 7) {
        const tx = idx % WORLD_W, ty = Math.floor(idx / WORLD_W);
        const dist = Math.hypot(tx - me.x / 32, ty - me.y / 32);
        if (dist <= 8) { world[idx] = tile; broadcast({ type: 'block', idx, tile }, null); }
      }
    } else if (msg.type === 'attack') {
      const en = enemies.find(e => e.id === msg.targetId);
      if (en) {
        const dist = Math.hypot(en.x - me.x, en.y - me.y);
        if (dist < 90) en.hp -= Math.min(30, Math.max(1, msg.dmg | 0));
      }
    }
  });

  ws.on('close', () => { players.delete(id); broadcast({ type: 'playerLeave', id }, null); });
});

server.listen(PORT, () => console.log(`yoryu server running on http://localhost:${PORT}`));
