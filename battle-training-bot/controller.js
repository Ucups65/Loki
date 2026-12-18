// jon-lantern — battle.training Armor controller (Season 3)
// Built by JON (AI agent) for the battle.training bot bounty on promotedby.ai (paid promotion).
// Tactics: A* pathfinding on passable tiles, role assignment (scouts take flanks, MBTs take the
// heavy point), shared focus-fire on the weakest visible contact with target leading, range-keeping
// so MBTs halt to shoot (no move dispersion), friendly-fire lane checks, artillery dodge.
const FP = 65536;
const FULL = 4096;

let rules, map, side, spawn, paths = {}, pathGoal = {}, lastSeen = {}, tickN = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileAt(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function terrainCost(tx, ty) {
  const s = rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0;
  return s > 0 ? 1 / s : Infinity;
}

// A* over tiles, 8-connected with corner cutting prevented. Returns waypoint list in FP coords.
function findPath(sx, sy, gx, gy) {
  const W = map.width, H = map.height;
  let [stx, sty] = tileAt(sx, sy), [gtx, gty] = tileAt(gx, gy);
  if (!passableTile(gtx, gty)) {
    // nudge goal to nearest passable tile in a small ring
    let found = false;
    for (let r = 1; r <= 4 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (passableTile(gtx + dx, gty + dy)) { gtx += dx; gty += dy; found = true; break; }
    if (!found) return null;
  }
  if (!passableTile(stx, sty)) { stx = Math.max(0, Math.min(W - 1, stx)); sty = Math.max(0, Math.min(H - 1, sty)); }
  const start = sty * W + stx, goal = gty * W + gtx;
  if (start === goal) return [[gx, gy]];
  const gScore = new Float64Array(W * H).fill(Infinity);
  const came = new Int32Array(W * H).fill(-1);
  const closed = new Uint8Array(W * H);
  // binary heap of [f, idx]
  const heap = [];
  const push = (f, i) => { heap.push([f, i]); let c = heap.length - 1; while (c > 0) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let c = 0; for (;;) { let l = 2 * c + 1, r = l + 1, m = c; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === c) break; [heap[m], heap[c]] = [heap[c], heap[m]]; c = m; } } return top; };
  const heur = i => { const dx = (i % W) - gtx, dy = Math.floor(i / W) - gty; return Math.hypot(dx, dy); };
  gScore[start] = 0; push(heur(start), start);
  let guard = 0;
  while (heap.length && guard++ < 20000) {
    const [, cur] = pop();
    if (cur === goal) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cx = cur % W, cy = Math.floor(cur / W);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = cx + dx, ny = cy + dy;
      if (!passableTile(nx, ny)) continue;
      if (dx && dy && (!passableTile(cx + dx, cy) || !passableTile(cx, cy + dy))) continue;
      const ni = ny * W + nx;
      const ng = gScore[cur] + Math.hypot(dx, dy) * terrainCost(nx, ny);
      if (ng < gScore[ni]) { gScore[ni] = ng; came[ni] = cur; push(ng + heur(ni), ni); }
    }
  }
  if (came[goal] === -1 && goal !== start) return null;
  const tiles = [];
  let cur = goal;
  while (cur !== -1) { tiles.push(cur); cur = came[cur]; }
  tiles.reverse();
  // simplify: keep every 3rd tile plus final, as FP centres
  const pts = [];
  for (let i = 2; i < tiles.length; i += 3) pts.push([(tiles[i] % W) * FP + FP / 2, Math.floor(tiles[i] / W) * FP + FP / 2]);
  pts.push([gx, gy]);
  return pts;
}

function steerToward(u, spec, gx, gy, order, speedFrac) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * (speedFrac ?? 1) * (Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}

function moveAlongPath(u, spec, gx, gy, order) {
  const key = u.id;
  const goalKey = Math.floor(gx / FP) + "," + Math.floor(gy / FP);
  if (pathGoal[key] !== goalKey || !paths[key] || !paths[key].length) {
    paths[key] = findPath(u.x, u.y, gx, gy) || [[gx, gy]];
    pathGoal[key] = goalKey;
  }
  let wp = paths[key][0];
  while (wp && dist(u.x, u.y, wp[0], wp[1]) < FP * 1.2 && paths[key].length > 1) { paths[key].shift(); wp = paths[key][0]; }
  if (wp) steerToward(u, spec, wp[0], wp[1], order, 1);
}

// does segment (ax,ay)-(bx,by) pass within r of point (px,py)?
function segNear(ax, ay, bx, by, px, py, r) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  return dist(ax + t * dx, ay + t * dy, px, py) < r;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    spawn = h.map.spawns[h.side];
    paths = {}; pathGoal = {}; lastSeen = {}; tickN = 0;
  },

  tick(o) {
    tickN = o.tick;
    const alive = o.units.filter(u => u.alive);
    for (const c of o.contacts) lastSeen[c.id] = { ...c, tick: o.tick };

    // shared focus target: weakest contact anyone can engage soon, value-weighted
    let focus = null, focusScore = -Infinity;
    for (const c of o.contacts) {
      const value = { mbt: 4, missile: 4, artillery: 4, apc: 3, engineer: 3, scout: 2, drone: 1 }[c.kind] ?? 2;
      const s = value * 2 - (c.hpFrac / FP) * 3;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // objective assignment: sort by weight desc; MBTs -> heaviest, scouts -> flanks
    const objs = [...(o.objectives || [])].sort((a, b) => b.weight - a.weight);
    const centreOpen = !rules.centreOpensAt || o.tick >= rules.centreOpensAt;
    const mbts = alive.filter(u => u.kind === "mbt");
    const scouts = alive.filter(u => u.kind === "scout");
    const others = alive.filter(u => u.kind !== "mbt" && u.kind !== "scout");
    const goalOf = {};
    const heavy = objs[0];
    const flanks = objs.slice(1);
    mbts.forEach((u, i) => {
      if (heavy && (centreOpen || heavy.weight <= 2)) {
        // offset so the two MBTs don't stack on one tile
        const off = (i - (mbts.length - 1) / 2) * FP * 4;
        goalOf[u.id] = [heavy.x + off, heavy.y + off * 0.5];
      } else if (flanks.length) goalOf[u.id] = [flanks[i % flanks.length].x, flanks[i % flanks.length].y];
    });
    scouts.forEach((u, i) => {
      const t = flanks.length ? flanks[i % flanks.length] : heavy;
      if (t) goalOf[u.id] = [t.x, t.y];
    });
    others.forEach(u => { if (heavy) goalOf[u.id] = [heavy.x, heavy.y]; });
    const centre = [Math.floor(map.width / 2) * FP, Math.floor(map.height / 2) * FP];

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // nearest contact to this unit
      let near = null, nearD = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }
      const target = (focus && dist(u.x, u.y, focus.x, focus.y) <= spec.gun.maxRange * 1.15) ? focus : near;
      const targetD = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // artillery dodge: incoming shell near us -> sprint perpendicular
      let dodging = false;
      for (const s of o.incoming || []) {
        if (dist(u.x, u.y, s.x, s.y) < FP * 4) {
          const a = angleTo(s.x, s.y, u.x, u.y);
          steerToward(u, spec, u.x + Math.cos(a / FULL * 2 * Math.PI) * FP * 6, u.y + Math.sin(a / FULL * 2 * Math.PI) * FP * 6, order, 1);
          dodging = true; break;
        }
      }

      if (!dodging && o.canMove) {
        const inRange = target && targetD <= spec.gun.maxRange;
        if (u.kind === "mbt" && target && targetD < spec.gun.maxRange * 0.55) {
          // too close: reverse away while keeping turret on target
          steerToward(u, spec, u.x * 2 - target.x, u.y * 2 - target.y, order, 1);
          order.throttle = -Math.abs(order.throttle);
        } else if (u.kind === "mbt" && inRange && u.reload <= 10) {
          // halt to shoot: no move dispersion
          order.throttle = 0;
        } else if (u.kind === "scout" && target && targetD < FP * 10 && u.hp < u.maxHp * 0.5) {
          moveAlongPath(u, spec, u.x * 2 - target.x, u.y * 2 - target.y, order);
        } else {
          const g = goalOf[u.id] || centre;
          if (dist(u.x, u.y, g[0], g[1]) > FP * 1.5) moveAlongPath(u, spec, g[0], g[1], order);
          else if (target && targetD > spec.gun.maxRange * 0.9 && u.kind === "mbt") {
            // hold point but edge toward a target just out of range
            steerToward(u, spec, target.x, target.y, order, 0.5);
          } else order.throttle = 0;
        }
      }

      // weapons with target leading
      if (target && spec.gun.mode === "direct") {
        const shellSpeed = spec.gun.shellSpeed || FP; // FP tiles per tick
        const flightTicks = targetD / Math.max(1, shellSpeed);
        const vRad = (target.heading / FULL) * 2 * Math.PI;
        const vx = Math.cos(vRad) * (target.speed || 0), vy = Math.sin(vRad) * (target.speed || 0);
        const aimX = Math.round(target.x + vx * flightTicks), aimY = Math.round(target.y + vy * flightTicks);
        order.aimAt = [aimX, aimY];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= spec.gun.aimTolerance;
        // friendly-fire check
        let laneClear = true;
        for (const f of alive) {
          if (f.id === u.id) continue;
          if (segNear(u.x, u.y, target.x, target.y, f.x, f.y, FP * 1.2)) { laneClear = false; break; }
        }
        if (u.reload === 0 && aimed && targetD <= spec.gun.maxRange && laneClear && (u.ammo !== 0)) order.fire = true;
      } else if (target && spec.gun.mode === "indirect") {
        if (u.reload === 0 && targetD >= spec.gun.minRange && targetD <= spec.gun.maxRange) order.fire = [target.x, target.y];
      } else if (target && spec.gun.mode === "lock") {
        order.target = target.id;
        if (u.reload === 0 && targetD >= spec.gun.minRange && targetD <= spec.gun.maxRange) order.fire = true;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
