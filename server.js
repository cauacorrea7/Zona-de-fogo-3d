"use strict";
/* Zona de Fogo 3D — servidor online (salas com codigo, ate 14 jogadores)
   Node puro, zero dependencias: HTTP + SSE (servidor -> jogador) + POST (jogador -> servidor).
   Salas ficam na memoria; sem banco de dados. Porta pela variavel PORT. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { createShop, rankedDelta, rankFromPoints, rankedQuitPenalty } = require("./shop");
const shop = createShop(process.env);

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 14; // sala online ate 14 (igual ao solo: maximo 14 no mapa)
/* RANQUEADA online: fila publica junta players reais ate 14; se
   demorar, completa com bots DO SERVIDOR (iguais pra todos). */
const RANKED_TOTAL = 14;
const RANKED_QUEUE_MS = parseInt(process.env.RANKED_QUEUE_MS || "10000", 10);
/* QUITOU da ranqueada: reconectar em ate 60s nao pune; passou disso
   (ou saiu pelo botao) = colocacao do momento + punicao extra. */
const RANKED_RECONNECT_MS = parseInt(process.env.RANKED_RECONNECT_MS || "60000", 10);
const RANKED_BOT_NAMES = ["Rex","Luna","Fox","Nina","Bolt","Maya","Zed","Ivy",
  "Thor","Lia","Kai","Bia","Leo","Mel","Rui","Ana","Davi","Lara"];
const MAX_ROOMS = 300;
/* Carencias: quem cria a sala troca pro WhatsApp pra mandar o codigo e o
   navegador do celular suspende a pagina. No lobby/espera o jogador so cai
   depois de 5 min sem sinal; na partida, 90 s (com reconexao pelo token).
   Sala vazia fica viva 15 min esperando o amigo digitar o codigo. */
const PLAYER_TIMEOUT_MS = parseInt(process.env.PLAYER_TIMEOUT_MS || "90000", 10);
const LOBBY_TIMEOUT_MS = parseInt(process.env.LOBBY_TIMEOUT_MS || "300000", 10);
const EMPTY_ROOM_TTL_MS = parseInt(process.env.EMPTY_ROOM_TTL_MS || "900000", 10);
const MAP_HALF = 264;   // mapa gigante 528x528 (igual ao cliente)
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem letras/numeros confusos
const SPAWNS = [
  [-24, 65], [196, 196], [-196, 196], [196, -196], [-196, -196],
  [36, 200], [200, 36], [-200, 36], [120, 120], [-120, 120],
  [120, -120], [-120, -120], [0, 220], [220, 0], [0, -220],
  [-220, 0], [160, 60], [-160, -60], [60, -160], [-60, 160]
];
// skins de arma validas (so visual: cor do rastro da bala pros outros)
const GUN_SKIN_IDS = ["arma_ouro", "arma_neon", "arma_chamas", "arma_gelo",
  "arma_raio", "arma_caveira", "arma_galaxia", "arma_dragao",
  "arma_dragao_fogo", "arma_caveira_neon", "arma_samurai_gelo", "arma_rei_galaxia"];
/* Atributo estilo Free Fire: Velocidade +2 = cadencia +10% (+5%/ponto).
   Servidor aceita o intervalo menor SO pra quem tem a skin equipada nos
   cosmeticos da conta; teto continua (tolerancia de rede de 12ms). */
const GUN_ATTRS = { arma_dragao_fogo: { velocidade: 2 }, arma_caveira_neon: { velocidade: 2 },
  arma_samurai_gelo: { velocidade: 2 }, arma_rei_galaxia: { velocidade: 2 } };
/* mesma tabela do cliente (estilo FF): cadencia de cada arma */
const WEAPON_RATE_MS = { pistola: 200, rifle: 105, escopeta: 950, fuzil: 155,
  mp40: 72, ump: 92, awm: 1600, scar: 125, uzi: 52 };
/* skin equipada NAQUELA arma (mapa da conta; conta antiga cai no gun unico) */
function gunSkinFor(p, weapon) {
  const cos = (p && p.cosmetics) || {};
  const id = (cos.guns && weapon && cos.guns[weapon]) || cos.gun || null;
  if (!id) return null;
  if (GUN_SKIN_IDS.includes(id)) return id;   // legado
  /* skin criada pelo dono: definicao vem da conta (shop), com a arma
     dela; skin de outra arma nao vale */
  const def = cos.gunDefs && cos.gunDefs[id];
  return def && def.weapon === weapon ? id : null;
}
function gunAttrsFor(p, weapon) {
  /* atributo SO nas 4 skins do print E so no Rifle Rapido: nas outras
     armas e em qualquer outra skin (criada no painel inclusive, mesmo
     com atributo antigo no banco) nao tem bonus nenhum */
  if (weapon !== "rifle") return {};
  const id = gunSkinFor(p, weapon);
  return (id && GUN_ATTRS[id]) || {};
}
function shotMinIntervalMs(p, weapon) {
  const base = WEAPON_RATE_MS[weapon] || 110;
  const attrs = gunAttrsFor(p, weapon);
  const mult = 1 + 0.05 * (attrs.velocidade || 0);
  return Math.max(35, base / mult - 12); // -12ms de tolerancia de rede
}
/* Caixa de loot do morto (online): servidor guarda posicao + itens
   resumidos, quem pegar primeiro leva (validado aqui, sem duplicar). */
const LOOT_BOX_TTL_MS = 120000;
function publicLootBox(b, now) {
  return { id: b.id, x: r2(b.x), z: r2(b.z), from: b.from, drop: !!b.drop,
    left: Math.max(0, b.expiresAt - (now || Date.now())), items: b.items };
}
function cleanInv(inv) {
  const n = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  inv = inv && typeof inv === "object" ? inv : {};
  return { kits: n(inv.kits, 9), grenades: n(inv.grenades, 9),
    ice: n(inv.ice, 9), ammo: n(inv.ammo, 400),
    scope: [2, 4].includes(Number(inv.scope)) ? Number(inv.scope) : 0,
    scopeBag: (Array.isArray(inv.scopeBag) ? inv.scopeBag : [])
      .map(Number).filter((v) => v === 2 || v === 4).slice(0, 3),
    ammoType: ["hg", "ar", "sg", "smg", "sr"].includes(inv.ammoType) ? inv.ammoType : "ar" };
}
const WEAPONS = ["pistola", "rifle", "escopeta", "fuzil", "mp40", "ump",
  "awm", "scar", "uzi", "bastao", "maos"]; // maos = arma guardada (maos vazias)
/* teto de dano por tiro de cada arma (headshot de perto): cliente nao
   consegue mandar dano maior que o da arma que ele diz estar usando */
const WEAPON_MAX_DMG = { pistola: 54, rifle: 66, escopeta: 22, fuzil: 92,
  mp40: 43, ump: 54, awm: 280, scar: 80, uzi: 31, bastao: 75, maos: 18 };
/* alcance maximo aceito por arma (hit alem disso e ignorado) */
const WEAPON_MAX_RANGE = { pistola: 80, rifle: 140, escopeta: 45, fuzil: 185,
  mp40: 70, ump: 105, awm: 245, scar: 165, uzi: 55 };
const MELEE_DMG = 70, MELEE_RANGE = 3.2, MELEE_RATE_MS = 450;
const PUNCH_DMG = 18, PUNCH_RANGE = 2.8; // soco de maos vazias: dano baixo, so de perto
const MARK_RATE_MS = 700; // anti-spam da marcacao no mapa (1 por jogador)
/* Animacoes (emotes) do boneco: servidor valida o id, a duracao e o ritmo,
   guarda o emote ativo pro snapshot (quem entra depois ve) e cancela ao
   andar/atirar/apanhar/morrer. Posse na conta e conferida no cliente/loja. */
const EMOTES = { acenar: 2600, passinho: 3200, comemorar: 2800, rir: 3000,
                 forte: 3000, coracao: 3200, danca_fogo: 3600, sentar: 4000 };
const EMOTE_RATE_MS = 900; // anti-spam: no maximo 1 emote a cada 0,9 s
/* Vida maxima 200. Colete/capacete com DURABILIDADE (estilo FF):
   colete segura tiro no corpo, capacete segura capa; a parte segurada
   sai da durabilidade e, zerando, o equipamento quebra e some. */
const MAX_HP = 200;
const ARMOR_VEST_RED = [0, 0.20, 0.35, 0.45, 0.55];
const ARMOR_HELM_RED = [0, 0.10, 0.15, 0.20, 0.25];
const ARMOR_VEST_DUR = [0, 80, 130, 190, 260];
const ARMOR_HELM_DUR = [0, 50, 80, 120, 170];
function cleanArmorLevel(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : 0; // nivel invalido = sem protecao
}
function armorMaxDur(kind, level) {
  return (kind === "helm" ? ARMOR_HELM_DUR : ARMOR_VEST_DUR)[level] || 0;
}
function cleanPose(v) {
  const n = Number(v);
  return n === 1 || n === 2 ? n : 0; // 0 em pe, 1 agachado, 2 deitado
}
/* Aviao do inicio: rota igual pra sala toda + instante de inicio.
   Estado de queda: 0 chao, 1 no aviao, 2 caindo, 3 paraquedas. */
const PLANE_Y = 84;
const PLANE_DUR_MS = parseInt(process.env.PLANE_DUR_MS || "22600", 10);
const PLANE_DELAY_MS = parseInt(process.env.PLANE_DELAY_MS || "4000", 10);
const CHUTE_OPEN_Y = 28;
/* posicao do aviao na rota (t 0..1) + direcao */
function planePosAt(route, t) {
  const k = Math.max(0, Math.min(1, t));
  return { x: route.x1 + (route.x2 - route.x1) * k,
           z: route.z1 + (route.z2 - route.z1) * k };
}
function planeDir(route) {
  const dx = route.x2 - route.x1, dz = route.z2 - route.z1;
  const len = Math.hypot(dx, dz) || 1;
  return { x: dx / len, z: dz / len, len };
}
/* ponto da rota mais perto do alvo = hora de pular pra cair nele */
function jumpTFor(route, tx, tz) {
  const d = planeDir(route);
  const proj = ((tx - route.x1) * d.x + (tz - route.z1) * d.z) / d.len;
  return Math.max(0.04, Math.min(0.96, proj));
}
function cleanDrop(v) {
  const n = Number(v);
  return n === 1 || n === 2 || n === 3 ? n : 0;
}
function makePlaneRoute() {
  const ang = Math.random() * Math.PI * 2;
  const dx = Math.sin(ang), dz = Math.cos(ang);
  const off = (Math.random() * 2 - 1) * 115;
  const cx = -dz * off, cz = dx * off, half = 305;
  return { x1: r2(cx - dx * half), z1: r2(cz - dz * half),
           x2: r2(cx + dx * half), z2: r2(cz + dz * half),
           y: PLANE_Y, dur: PLANE_DUR_MS / 1000, startAt: null };
}
function publicPlane(room) {
  return room.plane ? { ...room.plane } : null;
}
/* Parede de gelo: servidor guarda posicao, vida e expiracao; snapshot
   repassa pra todos (colocar, apanhar, quebrar e derreter sincronizados). */
const ICE_HP = 300, ICE_TTL_MS = 30000, ICE_MAX_PER_PLAYER = 6, ICE_MAX_ROOM = 24;
function publicWall(w, now) {
  return { id: w.id, x: r2(w.x), z: r2(w.z), ry: r2(w.ry),
           hp: Math.max(0, Math.ceil(w.hp)),
           ttl: Math.max(0, Math.round((w.expiresAt - now) / 100) / 10) };
}
/* segmento (x1,z1)->(x2,z2) cruza a parede girada? (teste no referencial dela) */
function segmentHitsWall(x1, z1, x2, z2, w) {
  const c = Math.cos(-w.ry), s = Math.sin(-w.ry);
  const ax = (x1 - w.x) * c - (z1 - w.z) * s, az = (x1 - w.x) * s + (z1 - w.z) * c;
  const bx = (x2 - w.x) * c - (z2 - w.z) * s, bz = (x2 - w.x) * s + (z2 - w.z) * c;
  const hw = 1.15, hd = 0.14;
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dz = bz - az;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  return clip(-dx, ax + hw) && clip(dx, hw - ax) && clip(-dz, az + hd) && clip(dz, hd - az);
}
function damageWall(room, wall, amount) {
  wall.hp -= amount;
  if (wall.hp <= 0) room.walls.delete(wall.id);
}
function armorReduction(p, head) {
  return head ? ARMOR_HELM_RED[p.helm || 0] : ARMOR_VEST_RED[p.vest || 0];
}
/* desconta a durabilidade do equipamento certo; devolve dano na vida
   e qual equipamento quebrou (se quebrou). Servidor e dono disso. */
function applyArmor(p, amount, head, now) {
  const kind = head ? "helm" : "vest";
  const level = p[kind] || 0;
  if (!level || amount <= 0) return { dmg: amount, broken: null };
  const absorbed = amount * armorReduction(p, head);
  const durKey = kind + "Dur";
  if (p[durKey] == null) p[durKey] = armorMaxDur(kind, level);
  p[durKey] -= absorbed;
  let broken = null;
  if (p[durKey] <= 0) {
    p[durKey] = 0; p[kind] = 0; broken = kind;
    p.armorResetUntil = (now || Date.now()) + 1200; // ignora nivel velho a caminho
  }
  return { dmg: amount - absorbed, broken };
}

/* ---------- pagina do jogo (gzip uma vez, na memoria) ---------- */
const indexPath = path.join(__dirname, "index.html");
let indexHtml = null, indexGz = null, indexEtag = "";
function loadIndex() {
  indexHtml = fs.readFileSync(indexPath);
  indexGz = zlib.gzipSync(indexHtml, { level: 9 });
  indexEtag = '"' + crypto.createHash("sha1").update(indexHtml).digest("hex").slice(0, 16) + '"';
}
loadIndex();

/* ---------- salas ---------- */
const rooms = new Map(); // code -> room

function randCode() {
  let code = "";
  do {
    code = "";
    for (let i = 0; i < 4; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  } while (rooms.has(code));
  return code;
}
function cleanCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
}
function cleanName(name) {
  const n = String(name || "").replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, 16);
  return n || "Jogador";
}
function cleanColor(c) {
  const n = parseInt(c, 10);
  return Number.isFinite(n) && n >= 0 && n <= 0xffffff ? n : 0xff8a1e;
}
function clamp(v, a, b) { v = Number(v); return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : a; }
function r2(v) { return Math.round(v * 100) / 100; }

/* Zona: linha do tempo igual pra todos, calculada do relogio do servidor.
   Ciclo: espera -> fecha em 4 etapas -> espera -> recomeca. */
const ZONE_STAGES = [185, 125, 68, 26];   // proporcional ao mapa 528
function seededRand(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function zoneAt(room, now) {
  /* Gas bem mais lento (pedido do Vice): ~2x o tempo de antes.
     Antes: espera 34s, fecha em 20s, pausa 22s, fim 35s (ciclo 215s).
     Agora: espera 70s, fecha em 40s, pausa 45s, fim 70s (ciclo 435s). */
  const WAIT1 = 70, SHRINK = 40, WAIT = 45, WAIT_END = 70;
  const cycleDur = (WAIT1 + SHRINK + WAIT + SHRINK + WAIT + SHRINK + WAIT + SHRINK + WAIT_END) * 1000;
  const elapsed = now - room.createdAt;
  const cycle = Math.floor(elapsed / cycleDur);
  let t = (elapsed % cycleDur) / 1000;
  const rnd = seededRand(room.seed + cycle * 7919);
  let x = 0, z = 0, r = MAP_HALF + 6;
  const segments = [];
  segments.push({ dur: WAIT1, phase: "wait", stage: 0, fromX: x, fromZ: z, fromR: r, toX: x, toZ: z, toR: r });
  for (let s = 0; s < 4; s++) {
    const toR = ZONE_STAGES[s];
    const maxOff = Math.max(0, r - toR - 4);
    const toX = x + (rnd() * 2 - 1) * maxOff * 0.6;
    const toZ = z + (rnd() * 2 - 1) * maxOff * 0.6;
    segments.push({ dur: SHRINK, phase: "shrink", stage: s + 1, fromX: x, fromZ: z, fromR: r, toX, toZ, toR });
    x = toX; z = toZ; r = toR;
    segments.push({ dur: s === 3 ? WAIT_END : WAIT, phase: "wait", stage: s + 1, fromX: x, fromZ: z, fromR: r, toX: x, toZ: z, toR: r });
  }
  for (const seg of segments) {
    if (t < seg.dur) {
      const k = seg.phase === "shrink" ? t / seg.dur : 0;
      return {
        x: r2(seg.fromX + (seg.toX - seg.fromX) * k),
        z: r2(seg.fromZ + (seg.toZ - seg.fromZ) * k),
        r: r2(seg.fromR + (seg.toR - seg.fromR) * k),
        toX: r2(seg.toX), toZ: r2(seg.toZ), toR: seg.toR,
        phase: seg.phase, stage: seg.stage, cycle,
        tLeft: Math.max(0, Math.round(seg.dur - t))
      };
    }
    t -= seg.dur;
  }
  const last = segments[segments.length - 1];
  return { x: last.toX, z: last.toZ, r: last.toR, toX: last.toX, toZ: last.toZ, toR: last.toR, phase: "wait", stage: 4, cycle, tLeft: 0 };
}

/* Sala que ficou vazia esperando recomeca limpa quando alguem entra:
   zona volta pro inicio e o aviao ganha rota nova (ninguem nasce no meio
   da zona fechada nem perde o voo). */
function resetRoomFresh(room, now) {
  room.createdAt = now;
  room.seed = crypto.randomInt(1e9);
  room.plane = makePlaneRoute();
  if (room.walls) room.walls.clear();
  if (room.marks) room.marks.clear();
  if (room.lootBoxes) room.lootBoxes.clear();
  room.air = null;
  room.emptySince = 0;
}
function newPlayer(room, name, color) {
  const slot = room.players.size % SPAWNS.length;
  const spawn = SPAWNS[slot];
  return {
    id: crypto.randomBytes(6).toString("hex"),
    token: crypto.randomBytes(12).toString("hex"),
    name: cleanName(name), color: cleanColor(color), slot,
    x: spawn[0], y: 0, z: spawn[1], ry: Math.PI,
    hp: MAX_HP, alive: true, started: false,
    weapon: "pistola", speed: 0, grounded: true, firing: false, pose: 0, drop: 0,
    vest: 0, helm: 0, vestDur: 0, helmDur: 0, backpack: 0, armorResetUntil: 0, inv: cleanInv(null),
    cosmetics: { skin: null, gun: null, guns: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null },
    scope: 0,
    kills: 0, deaths: 0, respawnAt: 0, spawnCount: 0,
    bot: false, sessionToken: null, capas: 0, place: 0, rankedAwarded: false,
    quit: false, disconnectedAt: 0,
    teamId: null, teamPlace: 0, downed: false, bleedHp: 0, downedUntil: 0,
    reviveBy: null, reviveUntil: 0, downedBy: null,
    emote: null, emoteUntil: 0, lastEmoteAt: 0,
    lastSeen: Date.now(), lastStateAt: 0, lastShotAt: 0, lastBoomAt: 0, lastHealAt: 0, lastIceAt: 0,
    lastMeleeAt: 0, lastMarkAt: 0,
    hitWindow: [], sse: null
  };
}
function publicPlayer(p, now) {
  const emoteLeft = p.emote && p.emoteUntil > (now || Date.now())
    ? p.emoteUntil - (now || Date.now()) : 0;
  return {
    id: p.id, name: p.name, color: p.color,
    x: r2(p.x), y: r2(p.y), z: r2(p.z), ry: r2(p.ry),
    hp: Math.max(0, Math.ceil(p.hp)), alive: p.alive, started: p.started,
    weapon: p.weapon, speed: r2(p.speed), grounded: p.grounded, firing: p.firing,
    pose: p.pose || 0, ds: p.drop || 0, vest: p.vest || 0, helm: p.helm || 0,
    vd: Math.ceil(p.vestDur || 0), hd: Math.ceil(p.helmDur || 0),
    bp: p.backpack || 0,
    em: emoteLeft > 0 ? { id: p.emote, left: emoteLeft } : null,
    kills: p.kills, deaths: p.deaths, bot: !!p.bot, place: p.place || 0,
    team: p.teamId || null, downed: !!p.downed,
    bleed: p.downed ? Math.max(0, Math.ceil(p.bleedHp || 0)) : 0,
    downLeft: p.downed ? Math.max(0, (p.downedUntil || 0) - (now || Date.now())) : 0,
    reviving: !!(p.reviveBy && p.reviveUntil > (now || Date.now())),
    level: Math.max(1, Math.min(100, Math.floor(Number(p.cosmetics && p.cosmetics.level) || 1))),
    cosmetics: p.cosmetics || { skin: null, gun: null, guns: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null },
    sc: p.scope || 0
  };
}
function snapshot(room, now) {
  return {
    type: "snap", t: now, code: room.code,
    zone: zoneAt(room, now),
    plane: publicPlane(room),
    players: [...room.players.values()].map((p) => publicPlayer(p, now)),
    walls: [...(room.walls || new Map()).values()].map((w) => publicWall(w, now)),
    loot: [...(room.lootBoxes || new Map()).values()].map((b) => publicLootBox(b, now)),
    seed: room.seed, air: publicAir(room, now),
    ranked: publicRanked(room, now),
    marks: [...(room.marks || new Map()).values()]
  };
}
function sseSend(p, obj) {
  if (!p.sse) return;
  try { p.sse.write("data: " + JSON.stringify(obj) + "\n\n"); } catch (e) { /* conexao caiu */ }
}
function broadcast(room, obj, exceptId) {
  for (const p of room.players.values()) if (p.id !== exceptId) sseSend(p, obj);
}
function broadcastEvent(room, ev, exceptId) {
  broadcast(room, { type: "event", ev }, exceptId);
}

function clearEmote(room, p, notify) {
  if (!p.emote) return false;
  p.emote = null; p.emoteUntil = 0;
  if (notify) broadcastEvent(room, { kind: "emote", id: p.id, emote: null }, p.id);
  return true;
}
function spawnLootBox(room, victim, now) {
  if (!room.lootBoxes) room.lootBoxes = new Map();
  const items = [];
  let seq = 0;
  const add = (it) => items.push(Object.assign({ iid: "i" + (++seq) }, it));
  if (WEAPONS.includes(victim.weapon) && victim.weapon !== "bastao" && victim.weapon !== "maos")
    add({ type: "weapon", weapon: victim.weapon });
  const inv = victim.inv || cleanInv(null);
  if (inv.ammo > 0) add({ type: "ammo", weapon: inv.ammoType, amount: Math.min(inv.ammo, 120) });
  for (let i = 0; i < inv.kits; i++) add({ type: "kit" });
  for (let i = 0; i < inv.grenades; i++) add({ type: "grenade" });
  for (let i = 0; i < inv.ice; i++) add({ type: "ice" });
  if (victim.vest > 0) add({ type: "vest", level: victim.vest, dur: Math.ceil(victim.vestDur || 0) });
  if (victim.helm > 0) add({ type: "helm", level: victim.helm, dur: Math.ceil(victim.helmDur || 0) });
  if (victim.backpack > 0) add({ type: "backpack", level: victim.backpack });
  if (inv.scope) add({ type: "scope", level: inv.scope });
  (inv.scopeBag || []).forEach((lv) => add({ type: "scope", level: lv }));
  if (!items.length) add({ type: "kit" }); // caixa nunca vazia
  const box = { id: crypto.randomBytes(5).toString("hex"),
    x: clamp(victim.x, -MAP_HALF, MAP_HALF), z: clamp(victim.z, -MAP_HALF, MAP_HALF),
    from: victim.name, items, expiresAt: now + LOOT_BOX_TTL_MS };
  room.lootBoxes.set(box.id, box);
  victim.inv = cleanInv(null); // inventario foi pra caixa: sem duplicar
  broadcastEvent(room, { kind: "lootbox", box: publicLootBox(box, now) });
  return box;
}
/* ===== DROP DE AVIAO (airdrop) decidido no servidor =====
   Um por vez: primeiro ~60s de partida, depois a cada ~90s (max 5).
   Aviao cruza o mapa, solta a caixa no meio da rota, ela desce de
   paraquedas e vira caixa de loot forte (mesmo sistema da caixa do
   morto: quem pegar primeiro leva, some pra todos). */
const AIR_FIRST_MS = Number(process.env.AIR_FIRST_MS) || 60000;
const AIR_EVERY_MS = Number(process.env.AIR_EVERY_MS) || 90000;
const AIR_MAX = 5;
const AIR_Y = 78;
const AIR_SPEED = Number(process.env.AIR_SPEED) || 58;
const AIR_FALL_MS = Number(process.env.AIR_FALL_MS) || 10400;
const HOUSES = (() => {
  const spots = [[-24,54,0],[-28,-30,0],[30,-28,0],[-56,-56,Math.PI/2],
    [56,-58,-Math.PI/2],[-98,-30,Math.PI/2],[98,-32,-Math.PI/2],[-32,-98,0],
    [34,-100,0],[100,-100,-Math.PI/2],[30,32,Math.PI],[-56,58,Math.PI],
    [58,56,Math.PI],[-98,32,Math.PI/2],[98,34,-Math.PI/2],[-34,100,Math.PI],
    [36,102,Math.PI],[-100,100,Math.PI/2],[100,100,-Math.PI/2]];
  [[-196,-196],[196,-196],[-196,196],[196,196],[36,-200],[36,200],
   [-200,36],[200,36]].forEach((v, vi) => {
    [[-24,-19,0],[24,-19,Math.PI/2],[-24,21,Math.PI],[24,21,-Math.PI/2],
     [0,-38,0],[0,40,Math.PI]].forEach((o) => {
      const ox = vi >= 6 ? o[1] : o[0], oz = vi >= 6 ? o[0] : o[1];
      spots.push([v[0] + ox, v[1] + oz, o[2] + (vi % 2 ? Math.PI : 0)]);
    });
  });
  return spots.map((h, idx) => ({ idx, x: h[0], z: h[1], rot: h[2],
    doorX: h[0] + Math.sin(h[2]) * 7.1, doorZ: h[1] + Math.cos(h[2]) * 7.1 }));
})();
const HOUSE_SPOTS = HOUSES.map((h) => [h.x, h.z]);
function houseLocalPoint(h, lx, lz) {
  const c = Math.cos(h.rot), sn = Math.sin(h.rot);
  return [h.x + lx * c + lz * sn, h.z - lx * sn + lz * c];
}
function houseLocalOf(h, x, z) {
  const dx = x - h.x, dz = z - h.z;
  const c = Math.cos(h.rot), sn = Math.sin(h.rot);
  return [dx * c - dz * sn, dx * sn + dz * c];
}
function insideHouse(x, z) {
  for (const h of HOUSES) {
    if (Math.abs(x - h.x) > 8 || Math.abs(z - h.z) > 8) continue;
    const [lx, lz] = houseLocalOf(h, x, z);
    if (Math.abs(lx) < 4.8 && Math.abs(lz) < 4.3) return h;
  }
  return null;
}
function distPointSeg(px, pz, x1, z1, x2, z2) {
  const dx = x2 - x1, dz = z2 - z1;
  const len2 = dx * dx + dz * dz || 1;
  let t = ((px - x1) * dx + (pz - z1) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + dx * t), pz - (z1 + dz * t));
}
/* linha de visao do servidor: parede de casa bloqueia (menos pela porta),
   gelo bloqueia. Usado pelos bots pra nao atirar atraves de parede. */
function serverLOS(room, x1, z1, x2, z2) {
  for (const h of HOUSES) {
    if (distPointSeg(h.x, h.z, x1, z1, x2, z2) > 8.5) continue;
    const aIn = insideHouse(x1, z1) === h, bIn = insideHouse(x2, z2) === h;
    if (aIn && bIn) continue;
    const door = houseLocalPoint(h, 0, 4.5);
    if (distPointSeg(door[0], door[1], x1, z1, x2, z2) < 1.05) continue;
    /* segmento cruza o retangulo da casa? amostra o meio do trecho */
    const steps = 14;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const [lx, lz] = houseLocalOf(h, x1 + (x2 - x1) * t, z1 + (z2 - z1) * t);
      if (Math.abs(lx) < 5 && Math.abs(lz) < 4.5) return false;
    }
  }
  if (room && room.walls)
    for (const w of room.walls.values())
      if (segmentHitsWall(x1, z1, x2, z2, w)) return false;
  return true;
}
/* bot nao atravessa parede de casa: cruzar o perimetro so pela porta */
function botMove(room, bot, nx, nz) {
  const tryMove = (tx, tz) => {
    for (const h of HOUSES) {
      if (Math.abs(tx - h.x) > 9 && Math.abs(bot.x - h.x) > 9) continue;
      if (Math.abs(tz - h.z) > 9 && Math.abs(bot.z - h.z) > 9) continue;
      const [ax, az] = houseLocalOf(h, bot.x, bot.z);
      const [bx, bz] = houseLocalOf(h, tx, tz);
      const aIn = Math.abs(ax) < 5 && Math.abs(az) < 4.5;
      const bIn = Math.abs(bx) < 5 && Math.abs(bz) < 4.5;
      if (aIn === bIn) continue;
      const door = houseLocalPoint(h, 0, 4.5);
      if (distPointSeg(door[0], door[1], bot.x, bot.z, tx, tz) < 1.15) continue;
      return false;
    }
    return true;
  };
  if (tryMove(nx, nz)) { bot.x = nx; bot.z = nz; return true; }
  if (tryMove(nx, bot.z)) { bot.x = nx; return true; }
  if (tryMove(bot.x, nz)) { bot.z = nz; return true; }
  return false;
}
function dropLootItems(rnd) {
  const items = [];
  let seq = 0;
  const add = (it) => items.push(Object.assign({ iid: "i" + (++seq) }, it));
  const guns = ["awm", "awm", "fuzil", "scar", "awm", "fuzil"];
  add({ type: "weapon", weapon: guns[(rnd() * guns.length) | 0] });
  add({ type: "scope", level: rnd() < 0.75 ? 4 : 2 });
  add({ type: "vest", level: rnd() < 0.4 ? 4 : 3 });
  add({ type: "helm", level: rnd() < 0.35 ? 4 : 3 });
  add({ type: "kit" }); if (rnd() < 0.7) add({ type: "kit" });
  add({ type: "grenade" }); if (rnd() < 0.6) add({ type: "grenade" });
  add({ type: "ice" }); if (rnd() < 0.6) add({ type: "ice" });
  add({ type: "ammo", weapon: "sr", amount: 15 });
  add({ type: "ammo", weapon: "ar", amount: 90 });
  if (rnd() < 0.5) add({ type: "backpack", level: 3 });
  return items;
}
function publicAir(room, now) {
  const a = room.air && room.air.active;
  if (!a) return null;
  return { id: a.id, x1: r2(a.x1), z1: r2(a.z1), x2: r2(a.x2), z2: r2(a.z2),
    y: AIR_Y, startAt: a.startAt, durMs: a.durMs, releaseAt: a.releaseAt,
    tx: r2(a.tx), tz: r2(a.tz), landAt: a.landAt, landed: !!a.landed,
    boxId: a.boxId || null };
}
function tickAirdrop(room, now) {
  if (!room.air) room.air = { count: 0, nextAt: room.createdAt + AIR_FIRST_MS, active: null };
  const air = room.air;
  const someonePlaying = [...room.players.values()].some((p) => p.started);
  if (air.active) {
    const a = air.active;
    if (!a.landed && now >= a.landAt) {
      a.landed = true;
      if (!room.lootBoxes) room.lootBoxes = new Map();
      const rnd = seededRand(room.seed + air.count * 104729 + 17);
      const box = { id: "drop" + a.id, x: a.tx, z: a.tz, from: "✈️ DROP",
        items: dropLootItems(rnd), expiresAt: now + 180000, drop: true };
      room.lootBoxes.set(box.id, box);
      a.boxId = box.id;
      broadcastEvent(room, { kind: "lootbox", box: publicLootBox(box, now) });
      broadcastEvent(room, { kind: "airdrop_landed", x: r2(a.tx), z: r2(a.tz) });
    }
    if (a.landed) {
      const box = a.boxId && room.lootBoxes && room.lootBoxes.get(a.boxId);
      if (!box || now > a.landAt + 180000) {
        air.active = null;
        air.nextAt = now + (AIR_EVERY_MS - 30000);
      }
    }
    return;
  }
  if (!someonePlaying || air.count >= AIR_MAX || now < air.nextAt) return;
  const zone = zoneAt(room, now);
  if (zone.r < 30) return;               // zona fechou demais: sem drop
  const rnd = seededRand(room.seed + air.count * 31337 + 5);
  let tx = zone.x, tz = zone.z;
  for (let tries = 0; tries < 24; tries++) {
    const ang = rnd() * Math.PI * 2;
    const rr = rnd() * Math.min(zone.r, 190) * 0.55;
    tx = clamp(zone.x + Math.sin(ang) * rr, -MAP_HALF + 18, MAP_HALF - 18);
    tz = clamp(zone.z + Math.cos(ang) * rr, -MAP_HALF + 18, MAP_HALF - 18);
    if (HOUSE_SPOTS.every((h) => Math.hypot(h[0] - tx, h[1] - tz) > 13)) break;
  }
  const ang = rnd() * Math.PI * 2;
  const dx = Math.sin(ang), dz = Math.cos(ang), half = 340;
  const durMs = Math.round((half * 2) / AIR_SPEED * 1000);
  air.count++;
  air.active = {
    id: air.count + "-" + (room.seed % 100000),
    x1: tx - dx * half, z1: tz - dz * half,
    x2: tx + dx * half, z2: tz + dz * half,
    startAt: now, durMs, releaseAt: now + durMs / 2,
    tx, tz, landAt: now + durMs / 2 + AIR_FALL_MS,
    landed: false, boxId: null
  };
  broadcastEvent(room, { kind: "airdrop", air: publicAir(room, now) });
}

/* ===== RANQUEADA ONLINE (fila publica, sem respawn) =====
   room.ranked = { state:"queue"|"playing"|"finished", matchId,
   queueEndsAt, startedAt, real, bots, total, alive, botAim, botDmg }
   Morreu = colocacao definida na hora (vivos restantes); ultimo
   vivo = BOOYAH. Pontos calculados na loja (shop) pelo resultado
   real da sala, 1x por jogador/partida. */
function publicRanked(room, now) {
  const r = room.ranked;
  if (!r) return null;
  const humans = [...room.players.values()].filter((p) => !p.bot).length;
  return { state:r.state, matchId:r.matchId, total:r.total,
           mode:r.mode || "solo",
           teams:r.teams || 0, teamsAlive:r.teamsAlive || 0,
           real:r.state === "queue" ? humans : r.real,
           bots:r.bots || 0, alive:r.alive != null ? r.alive : humans,
           queueEndsAt:r.queueEndsAt || 0, startedAt:r.startedAt || 0,
           serverNow:now || Date.now() };
}
function rankedBotDifficulty(room) {
  const pts = [...room.players.values()].filter((p) => !p.bot)
    .map((p) => p.cosmetics && p.cosmetics.ranked
      ? p.cosmetics.ranked.points : 1000);
  const avg = pts.length ? pts.reduce((a, b) => a + b, 0) / pts.length : 1000;
  const k = Math.max(0, Math.min(1, (avg - 1000) / 2600)); // Bronze->Mestre
  return { aim:0.26 + k * 0.34, dmg:0.75 + k * 0.65 };
}
function teamKeyOf(p) { return p.teamId || ("solo-" + p.id); }
function aliveTeams(room) {
  const set = new Set();
  for (const p of room.players.values()) if (p.alive) set.add(teamKeyOf(p));
  return set;
}
function startRanked(room, now) {
  const r = room.ranked;
  if (!r || r.state !== "queue") return;
  const humans = [...room.players.values()].filter((p) => !p.bot);
  r.real = humans.length;
  const diff = rankedBotDifficulty(room);
  r.botAim = diff.aim; r.botDmg = diff.dmg;
  r.mode = r.mode === "equipe" ? "equipe" : "solo";
  if (r.mode === "solo")
    humans.forEach((p) => { p.teamId = "solo-" + p.id; });
  room.plane = makePlaneRoute();
  room.plane.startAt = now + PLANE_DELAY_MS;
  /* equipes humanas (party). Bots completam primeiro a equipe dos
     players (ate 4, igual FF) e depois formam equipes adversarias. */
  const humanTeams = [...new Set(humans.map((p) => teamKeyOf(p)))];
  const teamSizes = {};
  humans.forEach((p) => { teamSizes[teamKeyOf(p)] = (teamSizes[teamKeyOf(p)] || 0) + 1; });
  const botTeams = [];
  let botsLeft = RANKED_TOTAL - room.players.size;
  if (r.mode === "equipe") {
    for (const tk of humanTeams)
      while (teamSizes[tk] < 4 && botsLeft > 0) {
        botTeams.push(tk); teamSizes[tk]++; botsLeft--;
      }
  }
  let botTeamSeq = 0;
  while (botsLeft > 0) {
    const tk = r.mode === "equipe" ? ("botteam-" + (++botTeamSeq)) : null;
    const size = r.mode === "equipe" ? Math.min(4, botsLeft) : 1;
    for (let i = 0; i < size; i++) botTeams.push(tk);
    botsLeft -= size;
  }
  const weapons = ["rifle","mp40","ump","scar","uzi","fuzil","escopeta","rifle","scar","mp40","awm","ump"];
  const closeW = ["mp40","escopeta","uzi","ump"], longW = ["fuzil","scar","awm","rifle"];
  const teamAnchor = {};
  humans.forEach((p) => { if (!teamAnchor[teamKeyOf(p)]) teamAnchor[teamKeyOf(p)] = [p.x, p.z]; });
  let bi = 0;
  while (room.players.size < RANKED_TOTAL) {
    const bot = newPlayer(room, RANKED_BOT_NAMES[bi % RANKED_BOT_NAMES.length],
      [0x2e9bff,0x37d67a,0xff4757,0xb45cff,0x17c3c3,0xffd23e][bi % 6]);
    bot.bot = true;
    bot.started = true;
    bot.weapon = weapons[bi % weapons.length];
    bot.aiWeapon2 = closeW.includes(bot.weapon)
      ? longW[bi % longW.length] : closeW[bi % closeW.length];
    bot.teamId = botTeams[bi] || ("solo-" + bot.id);
    const anchor = teamAnchor[bot.teamId];
    if (anchor) { /* companheiro nasce perto da equipe */
      bot.x = clamp(anchor[0] + (Math.random() * 2 - 1) * 14, -MAP_HALF + 16, MAP_HALF - 16);
      bot.z = clamp(anchor[1] + (Math.random() * 2 - 1) * 14, -MAP_HALF + 16, MAP_HALF - 16);
    } else {
      if (!teamAnchor[bot.teamId]) {
        const ang = Math.random() * Math.PI * 2, rad = 60 + Math.random() * 180;
        teamAnchor[bot.teamId] = [clamp(Math.sin(ang) * rad, -MAP_HALF + 16, MAP_HALF - 16),
                                  clamp(Math.cos(ang) * rad, -MAP_HALF + 16, MAP_HALF - 16)];
      }
      const a = teamAnchor[bot.teamId];
      bot.x = clamp(a[0] + (Math.random() * 2 - 1) * 16, -MAP_HALF + 16, MAP_HALF - 16);
      bot.z = clamp(a[1] + (Math.random() * 2 - 1) * 16, -MAP_HALF + 16, MAP_HALF - 16);
    }
    bot.aiTx = bot.x; bot.aiTz = bot.z; bot.aiPath = [];
    bot.aiThinkAt = now + Math.random() * 700;
    bot.aiShotAt = now + 2500 + Math.random() * 3000;
    bot.aiKits = 1; bot.aiGrenades = Math.random() < 0.6 ? 1 : 0;
    bot.aiIce = 1; bot.aiFlank = Math.random() < 0.5 ? -1 : 1;
    bot.vest = (Math.random() * 3) | 0; bot.helm = (Math.random() * 3) | 0;
    bot.vestDur = armorMaxDur("vest", bot.vest);
    bot.helmDur = armorMaxDur("helm", bot.helm);
    bot.inv = cleanInv({ kits: bot.aiKits, grenades: bot.aiGrenades, ice: bot.aiIce,
                         ammo: 90, ammoType: "ar" });
    bot.cosmetics = { skin:null, gun:null, guns:{}, title:null,
      level:20 + ((Math.random() * 60) | 0), influencer:false,
      nameColor:null, ranked:rankFromPoints(1000 + ((Math.random() * 1600) | 0)) };
    room.players.set(bot.id, bot);
    bi++;
  }
  r.bots = bi;
  r.total = room.players.size;
  r.alive = r.total;
  r.teams = aliveTeams(room).size;
  r.teamsAlive = r.teams;
  r.state = "playing";
  r.startedAt = now;
  room.createdAt = now;              // zona comeca junto da partida
  room.air = null;
  /* GERAL CAI DO AVIAO: humanos e bots comecam dentro do aviao
     (drop=1), pulam espalhados pela rota, queda guiada e
     paraquedas abre a 28m — igual ao solo/classico. */
  const route = room.plane;
  const start = planePosAt(route, 0);
  const dir = planeDir(route);
  for (const p of room.players.values()) {
    if (!p.alive) continue;
    const tx = p.x, tz = p.z;   // onde ele ia nascer = alvo da queda
    p.drop = 1; p.y = PLANE_Y - 1.2;
    p.x = start.x; p.z = start.z;
    p.ry = Math.atan2(dir.x, dir.z);
    p.speed = 0; p.grounded = false; p.pose = 0;
    if (p.bot) {
      p.dropTx = tx; p.dropTz = tz;
      p.jumpT = jumpTFor(route, tx, tz) + (Math.random() * 2 - 1) * 0.02;
      p.jumpT = Math.max(0.04, Math.min(0.97, p.jumpT));
      p.dropVy = 0; p.dropVx = 0; p.dropVz = 0;
      /* bot companheiro de humano segue o humano: pula quando ele
         pular e mira perto de onde ele cair (equipe cai junta) */
      p.followHuman = humans.some((h) => teamKeyOf(h) === teamKeyOf(p));
    }
  }
  broadcastEvent(room, { kind:"ranked_start", ranked:publicRanked(room, now),
                         plane:publicPlane(room), seed:room.seed });
}
function awardRanked(room, p, place, now, teamPlace, teamCount, opts) {
  const r = room.ranked;
  if (!r || p.bot || p.rankedAwarded) return;
  p.rankedAwarded = true;
  p.place = place;
  p.teamPlace = teamPlace || place;
  const seconds = Math.max(0, Math.floor((now - (r.startedAt || now)) / 1000));
  const quit = !!(opts && opts.quit);
  const penalty = quit ? rankedQuitPenalty(
    p.cosmetics && p.cosmetics.ranked ? p.cosmetics.ranked.points : 1000) : 0;
  const base = { kind:"ranked_result", place, kills:p.kills, capas:p.capas || 0,
                 quit, penalty, seconds, quitReason: quit ? (opts.reason || "saiu") : null,
                 total:r.total, real:r.real, bots:r.bots, seconds,
                 matchId:r.matchId, mode:r.mode || "solo",
                 teamPlace:teamPlace || place, teamCount:teamCount || r.total };
  shop.applyRankedOnline(p.sessionToken,
    { matchId:r.matchId, place, kills:p.kills, capas:p.capas || 0, seconds,
      team:r.mode === "equipe", quit })
    .then((res) => {
      sseSend(p, { type:"event", ev:Object.assign(base,
        { result:res || null, guest:!res }) });
    })
    .catch(() => sseSend(p, { type:"event", ev:Object.assign(base,
      { result:null, guest:true }) }));
}
/* colocacao da equipe -> pontos na mesma escala do solo (14):
   equipe #1 de 4 = 1, #2 = 7, #3 = 11, #4 = 14 */
function teamEffectivePlace(teamPlace, teamCount) {
  if (teamPlace <= 1) return 1;
  return Math.max(2, Math.min(14, Math.round(teamPlace / Math.max(1, teamCount) * 14)));
}
/* QUITOU (botao sair, fechar aba/app ou nao reconectar em 60s):
   colocacao do momento + punicao extra, 1x, so pra ele. Em equipe
   a equipe continua; o boneco morre e a caixa de loot fica. */
function rankedQuit(room, p, now, reason) {
  const r = room.ranked;
  if (!r || r.state !== "playing" || p.bot || !p.alive || p.rankedAwarded)
    return null;
  p.quit = true;
  const aliveCount = [...room.players.values()].filter((x) => x.alive).length;
  let place, teamPlace, teamCount;
  if (r.mode === "equipe") {
    teamCount = r.teams || aliveTeams(room).size;
    teamPlace = Math.max(1, aliveTeams(room).size);
    place = teamEffectivePlace(teamPlace, teamCount);
  } else {
    place = Math.max(1, aliveCount);
    teamPlace = place; teamCount = r.total;
  }
  p.place = place; p.teamPlace = teamPlace;
  const penalty = rankedQuitPenalty(
    p.cosmetics && p.cosmetics.ranked ? p.cosmetics.ranked.points : 1000);
  awardRanked(room, p, place, now, teamPlace, teamCount,
              { quit:true, reason:reason || "saiu" });
  broadcastEvent(room, { kind:"ranked_quit", id:p.id, name:p.name,
                         place, teamPlace, penalty, team:p.teamId || null });
  killPlayer(room, p, null, "quitou", now);
  return { place, teamPlace, penalty };
}
function rankedOnDeath(room, victim, now) {
  const r = room.ranked;
  if (!r || r.state !== "playing") return;
  r.alive = [...room.players.values()].filter((p) => p.alive).length;
  const teamsNow = aliveTeams(room);
  r.teamsAlive = teamsNow.size;
  if (r.mode !== "equipe") {
    if (!victim.place) {
      const place = Math.max(1, r.alive + 1);
      victim.place = place;
      awardRanked(room, victim, place, now, place, r.total);
    }
    if (r.alive === 1) {
      const winner = [...room.players.values()].find((p) => p.alive);
      winner.place = 1;
      r.state = "finished";
      awardRanked(room, winner, 1, now, 1, r.total);
      broadcastEvent(room, { kind:"ranked_end", winnerId:winner.id,
                             winnerName:winner.name, ranked:publicRanked(room, now) });
    } else if (r.alive === 0) {
      r.state = "finished";
      broadcastEvent(room, { kind:"ranked_end", winnerId:null,
                             winnerName:null, ranked:publicRanked(room, now) });
    }
    return;
  }
  /* EQUIPE: pontos so quando a equipe inteira cai (ou vence).
     Colocacao = equipes vivas no momento em que a equipe foi eliminada. */
  const vk = teamKeyOf(victim);
  const teamStillAlive = [...room.players.values()]
    .some((p) => p.alive && teamKeyOf(p) === vk);
  if (!teamStillAlive) {
    const teamPlace = Math.max(1, teamsNow.size + 1);
    const eff = teamEffectivePlace(teamPlace, r.teams || teamsNow.size + 1);
    for (const p of room.players.values())
      if (teamKeyOf(p) === vk && !p.place) {
        p.place = eff; p.teamPlace = teamPlace;
        awardRanked(room, p, eff, now, teamPlace, r.teams);
      }
    broadcastEvent(room, { kind:"team_wiped", team:vk, teamPlace,
                           teamsAlive:teamsNow.size });
  }
  if (teamsNow.size === 1) {
    const winKey = [...teamsNow][0];
    const winner = [...room.players.values()]
      .find((p) => p.alive && teamKeyOf(p) === winKey);
    r.state = "finished";
    for (const p of room.players.values())
      if (teamKeyOf(p) === winKey && !p.place) {
        p.place = 1; p.teamPlace = 1;
        if (p.downed) { p.downed = false; p.hp = Math.max(p.hp, 40); }
        awardRanked(room, p, 1, now, 1, r.teams);
      }
    broadcastEvent(room, { kind:"ranked_end",
      winnerId:winner ? winner.id : null,
      winnerName:winner ? winner.name : null, team:winKey,
      ranked:publicRanked(room, now) });
  } else if (teamsNow.size === 0) {
    r.state = "finished";
    broadcastEvent(room, { kind:"ranked_end", winnerId:null,
                           winnerName:null, ranked:publicRanked(room, now) });
  }
}

/* ===== BOTS INTELIGENTES da ranqueada (servidor) =====
   Entram em casa pela porta e pegam loot, usam cobertura/gelo,
   agacham, recuam e curam com kit, flanqueiam, trocam de arma pela
   distancia, jogam granada em quem se esconde, fogem do gas cedo,
   vao ao drop e levantam companheiro caido. Pensam em ritmo
   espacado (think) e andam no tick de 100ms sem atravessar parede. */
const BOT_WPN = {
  pistola:{ dmg:17, rate:520, range:42, ideal:[12,24] },
  rifle:{ dmg:15, rate:330, range:58, ideal:[16,30] },
  escopeta:{ dmg:42, rate:980, range:20, ideal:[5,11] },
  fuzil:{ dmg:23, rate:460, range:74, ideal:[30,52] },
  mp40:{ dmg:12, rate:260, range:36, ideal:[7,15] },
  ump:{ dmg:14, rate:300, range:44, ideal:[10,20] },
  awm:{ dmg:82, rate:1750, range:96, ideal:[38,65] },
  scar:{ dmg:19, rate:380, range:64, ideal:[20,36] },
  uzi:{ dmg:10, rate:220, range:30, ideal:[6,13] }
};
function botPathTo(bot, tx, tz) {
  const path = [];
  const fromHouse = insideHouse(bot.x, bot.z);
  const toHouse = insideHouse(tx, tz);
  if (fromHouse && fromHouse !== toHouse)
    path.push([fromHouse.doorX, fromHouse.doorZ]);
  if (toHouse && toHouse !== fromHouse)
    path.push([toHouse.doorX, toHouse.doorZ]);
  path.push([tx, tz]);
  bot.aiPath = path;
  bot.aiTx = tx; bot.aiTz = tz;
}
function botLootHouse(bot, now) {
  const roll = Math.random();
  if (roll < 0.3) { /* arma melhor / segunda arma */
    const pool = ["awm","fuzil","scar","mp40","rifle","ump","escopeta","uzi"];
    const w = pool[(Math.random() * pool.length) | 0];
    if (w !== bot.weapon) { bot.aiWeapon2 = bot.weapon; bot.weapon = w; }
  } else if (roll < 0.5) bot.aiKits = Math.min(3, (bot.aiKits || 0) + 1);
  else if (roll < 0.65) {
    bot.vest = Math.min(4, (bot.vest || 0) + 1);
    bot.vestDur = armorMaxDur("vest", bot.vest);
  } else if (roll < 0.78) {
    bot.helm = Math.min(4, (bot.helm || 0) + 1);
    bot.helmDur = armorMaxDur("helm", bot.helm);
  } else if (roll < 0.9) bot.aiGrenades = Math.min(3, (bot.aiGrenades || 0) + 1);
  else bot.aiIce = Math.min(3, (bot.aiIce || 0) + 1);
  bot.inv = cleanInv({ kits:bot.aiKits || 0, grenades:bot.aiGrenades || 0,
    ice:bot.aiIce || 0, ammo:90, ammoType:"ar" });
  bot.aiLootedAt = now;
}
function tickRevives(room, now) {
  for (const p of room.players.values()) {
    if (!p.alive || !p.downed) continue;
    if (p.reviveBy && p.reviveUntil && now >= p.reviveUntil) {
      const reviver = room.players.get(p.reviveBy);
      if (reviver && reviver.alive && !reviver.downed &&
          Math.hypot(reviver.x - p.x, reviver.z - p.z) <= 4.2) {
        p.downed = false; p.hp = 80; p.bleedHp = 0; p.downedUntil = 0;
        p.reviveBy = null; p.reviveUntil = 0; p.pose = 0;
        broadcastEvent(room, { kind:"revived", id:p.id, name:p.name,
                               byId:reviver.id, byName:reviver.name });
        broadcastEvent(room, { kind:"hp", id:p.id, hp:80, alive:true, downed:false });
        continue;
      }
      p.reviveBy = null; p.reviveUntil = 0;
    }
    const mateStanding = [...room.players.values()].some((q) =>
      q.id !== p.id && q.alive && !q.downed && teamKeyOf(q) === teamKeyOf(p));
    if (!mateStanding || (now >= (p.downedUntil || 0) && p.downedUntil))
      killPlayer(room, p, p.downedBy ? room.players.get(p.downedBy) : null,
                 "sangrou", now);
  }
}
/* queda do bot da ranqueada: aviao -> queda livre guiada ->
   paraquedas (abre a 28m) -> pouso. Mesma fisica do cliente. */
function tickBotDrop(room, bot, now) {
  const route = room.plane;
  if (!route || !route.startAt) { bot.drop = 0; bot.y = 0; return; }
  const dt = 0.1; /* tick do servidor */
  const elapsed = (now - route.startAt) / 1000;
  const dir = planeDir(route);
  if (bot.drop === 1) {
    const t = Math.max(0, elapsed / route.dur);
    const pp = planePosAt(route, t);
    bot.x = pp.x; bot.z = pp.z; bot.y = PLANE_Y - 1.2;
    bot.ry = Math.atan2(dir.x, dir.z);
    bot.speed = elapsed < 0 ? 0 : 27; bot.grounded = false;
    /* companheiro de humano espera o humano pular (equipe junta);
       se o humano demorar, o fim da rota joga todo mundo */
    let jump = t >= (bot.jumpT || 0.5);
    if (bot.followHuman && t < 0.97) {
      const mate = [...room.players.values()].find((q) =>
        !q.bot && q.alive && teamKeyOf(q) === teamKeyOf(bot));
      jump = !!(mate && (mate.drop === 2 || mate.drop === 3 ||
                         (mate.drop === 0 && mate.started)));
      if (mate && jump && mate.drop !== 1) {
        bot.dropTx = mate.x + (Math.random() * 2 - 1) * 9;
        bot.dropTz = mate.z + (Math.random() * 2 - 1) * 9;
      }
    }
    if (elapsed >= 0 && (jump || t >= 0.985)) {
      bot.drop = 2; bot.dropVy = -1;
      bot.y = PLANE_Y - 2.4;
      bot.dropVx = dir.x * 11; bot.dropVz = dir.z * 11;
    }
    return;
  }
  /* caindo / de paraquedas: guia ate o alvo (companheiro segue o
     humano enquanto ele tambem esta caindo) */
  if (bot.followHuman) {
    const mate = [...room.players.values()].find((q) =>
      !q.bot && q.alive && teamKeyOf(q) === teamKeyOf(bot));
    if (mate && (mate.drop === 2 || mate.drop === 3)) {
      bot.dropTx = mate.x + (bot._followOffX || (bot._followOffX = (Math.random() * 2 - 1) * 9));
      bot.dropTz = mate.z + (bot._followOffZ || (bot._followOffZ = (Math.random() * 2 - 1) * 9));
    }
  }
  const dx = (bot.dropTx != null ? bot.dropTx : bot.x) - bot.x;
  const dz = (bot.dropTz != null ? bot.dropTz : bot.z) - bot.z;
  const dist = Math.hypot(dx, dz);
  const maxSpeed = bot.drop === 2 ? 13 : 8;
  let tvx = 0, tvz = 0;
  if (dist > 1.2) {
    const sp = Math.min(maxSpeed, dist * 0.9);
    tvx = dx / dist * sp; tvz = dz / dist * sp;
  }
  const k = 1 - Math.exp(-(bot.drop === 2 ? 1.5 : 2.2) * dt);
  bot.dropVx += (tvx - bot.dropVx) * k;
  bot.dropVz += (tvz - bot.dropVz) * k;
  if (bot.drop === 2) {
    bot.dropVy = Math.max(-30, bot.dropVy - 27 * dt + bot.dropVy * 0.12 * dt);
  } else {
    bot.dropVy += (-5.0 - bot.dropVy) * (1 - Math.exp(-2.4 * dt));
  }
  bot.x = clamp(bot.x + bot.dropVx * dt, -MAP_HALF - 40, MAP_HALF + 40);
  bot.z = clamp(bot.z + bot.dropVz * dt, -MAP_HALF - 40, MAP_HALF + 40);
  bot.y += bot.dropVy * dt;
  bot.speed = Math.hypot(bot.dropVx, bot.dropVz);
  bot.grounded = false;
  if (bot.speed > 1) bot.ry = Math.atan2(bot.dropVx, bot.dropVz);
  if (bot.drop === 2 && bot.y <= CHUTE_OPEN_Y && bot.y > 0) bot.drop = 3;
  if (bot.y <= 0) {
    bot.y = 0; bot.drop = 0; bot.dropVy = 0;
    bot.dropVx = 0; bot.dropVz = 0; bot.speed = 0; bot.grounded = true;
    bot.x = clamp(bot.x, -MAP_HALF + 4, MAP_HALF - 4);
    bot.z = clamp(bot.z, -MAP_HALF + 4, MAP_HALF - 4);
    bot.aiThinkAt = now + 200 + Math.random() * 600;
    bot.aiPath = [];
    bot.aiShotAt = Math.max(bot.aiShotAt || 0, now + 1200);
  }
}
function tickRankedBots(room, now) {
  const r = room.ranked;
  if (!r || r.state !== "playing") return;
  room._botTick = (room._botTick || 0) + 1;
  const zone = zoneAt(room, now);
  tickRevives(room, now);
  let botIdx = 0;
  for (const bot of room.players.values()) {
    if (!bot.bot || !bot.alive) continue;
    bot.lastSeen = now;
    if (bot.drop) { tickBotDrop(room, bot, now); continue; }
    botIdx++;
    /* bot longe de todo humano dorme: atualiza 1 a cada 3 ticks
       (passo maior compensa, velocidade igual) */
    if (!bot.downed) {
      let nearHuman = false;
      for (const q of room.players.values()) {
        if (q.bot || !q.alive) continue;
        const dx = q.x - bot.x, dz = q.z - bot.z;
        if (dx * dx + dz * dz < 100 * 100) { nearHuman = true; break; }
      }
      bot._stepMult = nearHuman ? 1 : 3;
      if (!nearHuman && ((room._botTick + botIdx) % 3) !== 0) continue;
    } else bot._stepMult = 1;
    if (bot.downed) { bot.speed = 0; bot.pose = 2; continue; }
    const wpn = BOT_WPN[bot.weapon] || BOT_WPN.rifle;

    /* ---- pensar (espacado): alvo, objetivo, arma, cobertura ---- */
    if (now >= (bot.aiThinkAt || 0)) {
      bot.aiThinkAt = now + 340 + Math.random() * 380;
      /* inimigo visivel mais perto (sem fogo amigo, sem atraves de parede) */
      let target = null, best = 1e9, hiddenNear = null, hiddenD = 1e9;
      for (const other of room.players.values()) {
        if (other.id === bot.id || !other.alive || !other.started || other.drop)
          continue;
        if (teamKeyOf(other) === teamKeyOf(bot)) continue;
        const d = Math.hypot(other.x - bot.x, other.z - bot.z);
        if (d > 100) continue;
        if (serverLOS(room, bot.x, bot.z, other.x, other.z)) {
          const score = d + (other.downed ? 55 : 0); /* em pe primeiro */
          if (score < best) { best = score; target = other; bot.aiTargetD = d; }
        } else if (!other.downed && d < hiddenD) { hiddenD = d; hiddenNear = other; }
      }
      if (target && bot.aiTargetId !== target.id) {
        bot.aiTargetId = target.id;
        /* reacao conforme patente/dificuldade da fila */
        bot.aiReactAt = now + Math.max(140, 520 - (r.botAim || 0.3) * 620)
                        + Math.random() * 160;
      }
      if (!target) bot.aiTargetId = null;
      bot.aiTarget = target;
      bot.aiHidden = hiddenNear; bot.aiHiddenD = hiddenD;

      /* companheiro caido perto: vai levantar */
      let downMate = null, downD = 52;
      for (const other of room.players.values()) {
        if (other.id === bot.id || !other.alive || !other.downed) continue;
        if (teamKeyOf(other) !== teamKeyOf(bot)) continue;
        const d = Math.hypot(other.x - bot.x, other.z - bot.z);
        if (d < downD) { downD = d; downMate = other; }
      }
      bot.aiDownMate = downMate;

      const dz = Math.hypot(bot.x - zone.x, bot.z - zone.z);
      const gasDanger = dz > zone.r - 16;
      bot.aiGas = gasDanger;

      /* trocar de arma pela distancia */
      if (target && bot.aiWeapon2) {
        const d = bot.aiTargetD;
        const cur = BOT_WPN[bot.weapon], alt = BOT_WPN[bot.aiWeapon2];
        const scoreW = (w) => d < w.ideal[0] ? w.ideal[0] - d
          : d > w.ideal[1] ? (d - w.ideal[1]) * 0.7 : 0;
        if (alt && scoreW(alt) + 3 < scoreW(cur)) {
          const tmp = bot.weapon; bot.weapon = bot.aiWeapon2; bot.aiWeapon2 = tmp;
        }
      }

      /* objetivo de movimento */
      const healing = bot.aiHealUntil && now < bot.aiHealUntil;
      if (downMate && (!target || bot.aiTargetD > 17)) {
        bot.aiGoal = "revive";
        if (downD > 2.6) botPathTo(bot, downMate.x, downMate.z);
      } else if (bot.hp < 72 && (bot.aiKits || 0) > 0 && !healing &&
                 (!target || bot.hp < 46 || bot.aiTargetD > 24)) {
        /* recua pra cobertura e usa kit */
        bot.aiGoal = "heal";
        if (!bot.aiHealUntil || now > bot.aiHealUntil + 4000) {
          bot.aiHealUntil = now + 2600;
          bot.aiKits--; bot.aiHealDone = false;
          const away = target
            ? Math.atan2(bot.x - target.x, bot.z - target.z)
            : Math.random() * Math.PI * 2;
          botPathTo(bot,
            clamp(bot.x + Math.sin(away) * 13, -MAP_HALF + 10, MAP_HALF - 10),
            clamp(bot.z + Math.cos(away) * 13, -MAP_HALF + 10, MAP_HALF - 10));
        }
      } else if (gasDanger) {
        bot.aiGoal = "zone";
        const a = Math.random() * Math.PI * 2;
        botPathTo(bot, zone.x + Math.sin(a) * Math.min(zone.r * 0.45, 60),
                       zone.z + Math.cos(a) * Math.min(zone.r * 0.45, 60));
      } else if (target) {
        bot.aiGoal = "fight";
        bot.aiPath = [];
        if (Math.random() < 0.3) bot.aiFlank *= -1; /* flanqueia */
        /* vida baixa + cobertura perto: encosta na parede/caixa/gelo */
        if (bot.hp < 105 && Math.random() < 0.55) {
          let cover = null, coverD = 26;
          for (const h of HOUSES) {
            const d = Math.hypot(h.x - bot.x, h.z - bot.z);
            if (d < coverD) { coverD = d; cover = h; }
          }
          if (cover) {
            const awayA = Math.atan2(cover.x - target.x, cover.z - target.z);
            botPathTo(bot, cover.x + Math.sin(awayA) * 6.4,
                           cover.z + Math.cos(awayA) * 6.4);
            bot.aiCoverUntil = now + 1800 + Math.random() * 1600;
          }
        }
      } else {
        /* sem inimigo: drop perto > casa com loot > seguir equipe > zona */
        let dropBox = null;
        if (room.lootBoxes) for (const b of room.lootBoxes.values())
          if (b.drop && Math.hypot(b.x - bot.x, b.z - bot.z) < 78) dropBox = b;
        const mate = [...room.players.values()].find((p) =>
          !p.bot && p.alive && teamKeyOf(p) === teamKeyOf(bot));
        const mateD = mate ? Math.hypot(mate.x - bot.x, mate.z - bot.z) : 0;
        if (dropBox && dz < zone.r - 6) {
          bot.aiGoal = "drop";
          botPathTo(bot, dropBox.x, dropBox.z);
          bot.aiDropBoxId = dropBox.id;
        } else if (mate && mateD > 62) {
          bot.aiGoal = "follow";
          botPathTo(bot, mate.x + (Math.random() * 2 - 1) * 9,
                         mate.z + (Math.random() * 2 - 1) * 9);
        } else if (!bot.aiPath || !bot.aiPath.length) {
          /* casa mais perto dentro da zona: entra pela porta e pega loot */
          let house = null, houseD = 96;
          for (const h of HOUSES) {
            if (h.idx === bot.aiLastHouse) continue;
            if (Math.hypot(h.x - zone.x, h.z - zone.z) > zone.r - 7) continue;
            const d = Math.hypot(h.x - bot.x, h.z - bot.z);
            if (d < houseD) { houseD = d; house = h; }
          }
          if (house && Math.random() < 0.82) {
            bot.aiGoal = "loot";
            bot.aiLastHouse = house.idx;
            const inside = houseLocalPoint(house,
              (Math.random() * 2 - 1) * 2.4, (Math.random() * 2 - 1) * 1.8);
            bot.aiPath = [];
            if (!insideHouse(bot.x, bot.z))
              bot.aiPath.push([house.doorX, house.doorZ]);
            bot.aiPath.push(inside);
            bot.aiPath.push([house.doorX, house.doorZ]);
            bot.aiLootAt = 0;
          } else {
            bot.aiGoal = "roam";
            const a = Math.random() * Math.PI * 2;
            const rad = Math.random() * Math.max(16, Math.min(zone.r, 190) * 0.7);
            botPathTo(bot, zone.x + Math.sin(a) * rad, zone.z + Math.cos(a) * rad);
          }
        }
      }
      /* granada em quem ta escondido atras de parede/gelo */
      if (hiddenNear && hiddenD >= 9 && hiddenD <= 30 &&
          (bot.aiGrenades || 0) > 0 && now >= (bot.aiBoomAt || 0) &&
          Math.random() < 0.6) {
        bot.aiGrenades--; bot.aiBoomAt = now + 9000;
        broadcastEvent(room, { kind:"boom", id:bot.id,
          x:r2(hiddenNear.x), y:0.4, z:r2(hiddenNear.z) });
        for (const other of room.players.values()) {
          if (!other.alive || !other.started || other.drop) continue;
          if (teamKeyOf(other) === teamKeyOf(bot)) continue;
          const d = Math.hypot(other.x - hiddenNear.x, other.z - hiddenNear.z);
          if (d <= 8) damage(room, other, 25 + 145 * (1 - d / 8), bot,
                             "granada", now, { from:[hiddenNear.x, hiddenNear.z] });
        }
      }
      /* gelo de cobertura com vida baixa e inimigo olhando */
      if (target && bot.hp < 85 && (bot.aiIce || 0) > 0 &&
          now >= (bot.aiIceAt || 0) && bot.aiTargetD < 34 && room.walls) {
        bot.aiIce--; bot.aiIceAt = now + 12000;
        const a = Math.atan2(target.x - bot.x, target.z - bot.z);
        const wall = { id:crypto.randomBytes(6).toString("hex"), ownerId:bot.id,
          x:bot.x + Math.sin(a) * 1.9, z:bot.z + Math.cos(a) * 1.9,
          ry:a, hp:ICE_HP, expiresAt:now + ICE_TTL_MS };
        room.walls.set(wall.id, wall);
      }
    }

    /* cura terminou */
    if (bot.aiHealUntil && now >= bot.aiHealUntil && !bot.aiHealDone) {
      bot.aiHealDone = true;
      bot.hp = Math.min(MAX_HP, bot.hp + 85);
      broadcastEvent(room, { kind:"heal", id:bot.id });
      broadcastEvent(room, { kind:"hp", id:bot.id, hp:Math.ceil(bot.hp),
                             alive:true, downed:false });
    }
    const healingNow = bot.aiHealUntil && now < bot.aiHealUntil;

    /* ---- movimento ---- */
    let mx = 0, mz = 0, speed = 5.6;
    const target = bot.aiTarget && bot.aiTarget.alive ? bot.aiTarget : null;
    if (bot.aiGoal === "revive" && bot.aiDownMate && bot.aiDownMate.downed) {
      const mate = bot.aiDownMate;
      const d = Math.hypot(mate.x - bot.x, mate.z - bot.z);
      if (d <= 2.8) {
        speed = 0; bot.pose = 1;
        if (!mate.reviveBy) {
          mate.reviveBy = bot.id; mate.reviveUntil = now + 3500;
          broadcastEvent(room, { kind:"revive_start", id:mate.id,
                                 byId:bot.id, byName:bot.name });
        }
      } else { mx = (mate.x - bot.x) / d; mz = (mate.z - bot.z) / d; speed = 6.6; }
    } else if (target && bot.aiGoal === "fight" &&
               !(bot.aiCoverUntil && now < bot.aiCoverUntil &&
                 bot.aiPath && bot.aiPath.length)) {
      const d = Math.hypot(target.x - bot.x, target.z - bot.z);
      const ux = (target.x - bot.x) / (d || 1), uz = (target.z - bot.z) / (d || 1);
      const ideal = wpn.ideal;
      let radial = 0;
      if (d > ideal[1]) radial = 1;
      else if (d < ideal[0]) radial = -0.85;
      /* flanco: anda de lado enquanto mantem a distancia da arma */
      mx = ux * radial + uz * bot.aiFlank * 0.8;
      mz = uz * radial - ux * bot.aiFlank * 0.8;
      speed = bot.hp < 60 ? 6.2 : 5.4;
      bot.ry = Math.atan2(target.x - bot.x, target.z - bot.z);
    } else if (bot.aiPath && bot.aiPath.length) {
      const [tx, tz] = bot.aiPath[0];
      const d = Math.hypot(tx - bot.x, tz - bot.z);
      if (d < 1.7) {
        bot.aiPath.shift();
        /* chegou dentro da casa: pega loot e sai pela porta */
        if (bot.aiGoal === "loot" && insideHouse(bot.x, bot.z) &&
            now - (bot.aiLootedAt || 0) > 5000) {
          botLootHouse(bot, now);
          if (Math.hypot(bot.x - zone.x, bot.z - zone.z) < 130)
            broadcastEvent(room, { kind:"bot_loot", id:bot.id, name:bot.name });
        }
        if (bot.aiGoal === "drop" && bot.aiDropBoxId && room.lootBoxes) {
          const box = room.lootBoxes.get(bot.aiDropBoxId);
          if (box && box.items.length) {
            box.items.splice(0, Math.min(2, box.items.length));
            botLootHouse(bot, now);
            if (!box.items.length) room.lootBoxes.delete(box.id);
            broadcastEvent(room, { kind:"loot_update",
                                   box:publicLootBox(box, now) });
          }
          bot.aiDropBoxId = null;
        }
      } else {
        mx = (tx - bot.x) / d; mz = (tz - bot.z) / d;
        speed = bot.aiGoal === "zone" || bot.aiGoal === "drop" ? 6.9 : 6.1;
        bot.ry = Math.atan2(mx, mz);
      }
    }
    if (healingNow) speed = Math.min(speed, 2.2);
    const mLen = Math.hypot(mx, mz);
    if (mLen > 0.01 && speed > 0) {
      const step = speed * 0.1 * (bot._stepMult || 1); /* tick 100ms (x3 se dormindo longe) */
      const moved = botMove(room, bot,
        clamp(bot.x + mx / mLen * step, -MAP_HALF + 4, MAP_HALF - 4),
        clamp(bot.z + mz / mLen * step, -MAP_HALF + 4, MAP_HALF - 4));
      bot.speed = moved ? speed : 0;
      if (!moved && Math.random() < 0.25) { /* preso: desvia */
        bot.aiFlank *= -1; bot.aiPath = []; bot.aiThinkAt = now + 120;
      }
    } else bot.speed = 0;
    /* agacha na cobertura/curando/mira longa; senao em pe */
    bot.pose = (healingNow || (bot.aiCoverUntil && now < bot.aiCoverUntil) ||
                (target && bot.weapon === "awm" && bot.aiTargetD > 34) ||
                (bot.aiGoal === "revive" && bot.speed === 0)) ? 1 : 0;

    /* ---- tiro ---- */
    if (!target || healingNow || now < (bot.aiReactAt || 0) ||
        now < (bot.aiShotAt || 0)) continue;
    const dNow = Math.hypot(target.x - bot.x, target.z - bot.z);
    if (dNow > wpn.range || target.drop) continue;
    if (!serverLOS(room, bot.x, bot.z, target.x, target.z)) continue;
    bot.aiShotAt = now + wpn.rate * (0.85 + Math.random() * 0.45);
    bot.ry = Math.atan2(target.x - bot.x, target.z - bot.z);
    broadcastEvent(room, { kind:"shot", id:bot.id, weapon:bot.weapon, gun:null,
      from:[r2(bot.x), 1.5, r2(bot.z)],
      to:[[r2(target.x), 1.3, r2(target.z)]] });
    let hitChance = (r.botAim || 0.3) *
      (dNow < 14 ? 1.18 : dNow > 38 ? 0.52 : 0.88) *
      (target.speed > 3 ? 0.74 : 1) *
      (target.pose === 2 ? 0.55 : target.pose === 1 ? 0.78 : 1) *
      (bot.pose === 1 ? 1.18 : 1);
    if (target.downed) hitChance *= 1.3;
    if (Math.random() < hitChance) {
      const head = Math.random() < 0.12;
      damage(room, target, wpn.dmg * (r.botDmg || 1) * (0.85 + Math.random() * 0.35),
             bot, head ? "cabeca" : "tiro", now, { head });
    }
  }
}
function killPlayer(room, victim, killer, cause, now, head) {
  if (!victim.alive) return;
  clearEmote(room, victim, true); // morto nao danca
  victim.alive = false;
  victim.hp = 0;
  victim.downed = false; victim.bleedHp = 0; victim.downedUntil = 0;
  victim.reviveBy = null; victim.reviveUntil = 0;
  victim.drop = 0;
  victim.deaths++;
  victim.respawnAt = room.ranked ? 0 : now + 4000; // ranqueada: sem respawn
  if (killer && killer.id !== victim.id &&
      teamKeyOf(killer) !== teamKeyOf(victim)) {
    killer.kills++;
    if (head) killer.capas = (killer.capas || 0) + 1;
  }
  spawnLootBox(room, victim, now);
  broadcastEvent(room, {
    kind: "death",
    victimId: victim.id, victimName: victim.name,
    killerId: killer ? killer.id : null,
    killerName: killer ? killer.name : null,
    cause: cause || "tiro",
    head: !!head, team: victim.teamId || null
  });
  broadcastEvent(room, { kind:"hp", id:victim.id, hp:0, alive:false, downed:false });
  rankedOnDeath(room, victim, now);
}
function damage(room, victim, amount, killer, cause, now, opts) {
  if (!victim.alive || !victim.started) return 0;
  /* SEM FOGO AMIGO: companheiro de equipe nao toma dano (tiro, bastao,
     granada, bot). Dano em si mesmo (granada) e zona continuam valendo. */
  if (killer && killer.id !== victim.id && cause !== "zona" &&
      victim.teamId && teamKeyOf(killer) === teamKeyOf(victim))
    return 0;
  let broken = null;
  if (cause !== "zona" && !victim.downed) {
    const ap = applyArmor(victim, amount, !!(opts && opts.head), now);
    amount = ap.dmg; broken = ap.broken;
  }
  if (amount > 0) clearEmote(room, victim, true);
  /* apanhou levantando alguem: o levantamento cancela */
  if (amount > 0) for (const p of room.players.values())
    if (p.reviveBy === victim.id) { p.reviveBy = null; p.reviveUntil = 0; }
  const from = opts && opts.from ? opts.from
    : (killer && cause !== "zona" ? [r2(killer.x), r2(killer.z)] : null);
  const hurtEv = () => sseSend(victim, { type: "event", ev: {
    kind: "hurt", dmg: Math.round(amount), cause: cause || "tiro",
    head: !!(opts && opts.head), from: from, broken: broken,
    vest: victim.vest || 0, helm: victim.helm || 0,
    vd: Math.ceil(victim.vestDur || 0), hd: Math.ceil(victim.helmDur || 0),
    downed: !!victim.downed,
    killerName: killer && killer.id !== victim.id ? killer.name : null
  }});
  if (victim.downed) {
    /* caido: dano gasta o sangramento; zerou = eliminado de vez */
    victim.bleedHp -= amount;
    hurtEv();
    broadcastEvent(room, { kind:"hp", id:victim.id,
      hp:Math.max(0, Math.ceil(victim.bleedHp)), alive:true, downed:true });
    if (victim.bleedHp <= 0) killPlayer(room, victim, killer, cause, now, opts && opts.head);
    return amount;
  }
  victim.hp -= amount;
  if (victim.hp <= 0) {
    /* CAIDO estilo FF: na equipe, com companheiro em pe, cai e pode
       ser levantado (30s sangrando). Sem companheiro em pe = morte. */
    const mateStanding = room.ranked && room.ranked.mode === "equipe" &&
      [...room.players.values()].some((p) => p.id !== victim.id && p.alive &&
        !p.downed && teamKeyOf(p) === teamKeyOf(victim));
    if (mateStanding && cause !== "saiu" && cause !== "quitou") {
      victim.hp = 0; victim.downed = true; victim.bleedHp = 100;
      victim.downedUntil = now + 30000;
      victim.downedBy = killer && killer.id !== victim.id ? killer.id : null;
      victim.pose = 2; victim.firing = false;
      hurtEv();
      broadcastEvent(room, { kind:"downed", id:victim.id, name:victim.name,
        killerId:killer ? killer.id : null,
        killerName:killer ? killer.name : null, team:victim.teamId });
      broadcastEvent(room, { kind:"hp", id:victim.id, hp:100,
                             alive:true, downed:true });
      return amount;
    }
    hurtEv();
    killPlayer(room, victim, killer, cause, now, opts && opts.head);
    /* equipe toda caida sem ninguem pra levantar: elimina os caidos */
    if (room.ranked && room.ranked.mode === "equipe")
      for (const p of [...room.players.values()])
        if (p.alive && p.downed && teamKeyOf(p) === teamKeyOf(victim) &&
            ![...room.players.values()].some((q) => q.alive && !q.downed &&
              teamKeyOf(q) === teamKeyOf(victim)))
          killPlayer(room, p, p.downedBy ? room.players.get(p.downedBy) : null,
                     "sangrou", now);
    return amount;
  }
  hurtEv();
  /* vida na hora pra todos (sem esperar o snapshot de 100ms) */
  broadcastEvent(room, { kind:"hp", id:victim.id,
    hp:Math.max(0, Math.ceil(victim.hp)), alive:true, downed:false });
  return amount;
}

/* ---------- relogio do servidor: snapshot 10x/s, zona, respawn, limpeza ---------- */
let lastZoneTick = 0;
setInterval(() => {
  const now = Date.now();
  const zoneTick = now - lastZoneTick >= 500;
  if (zoneTick) lastZoneTick = now;
  for (const [code, party] of parties) {
    const room = party.roomCode ? rooms.get(party.roomCode) : null;
    const finished = room && room.ranked && room.ranked.state === "finished";
    if (now - party.lastSeen > 30 * 60 * 1000 ||
        (finished && now - party.lastSeen > 10 * 60 * 1000) ||
        (party.state !== "lobby" && !room && now - party.lastSeen > 60000))
      parties.delete(code);
  }
  for (const [code, room] of rooms) {
    // timeout: jogador sumiu (trocou de app / perdeu conexao). No lobby a
    // carencia e bem maior; na partida, menor mas com reconexao.
    for (const p of [...room.players.values()]) {
      const rankedLive = room.ranked && room.ranked.state === "playing" &&
                         p.alive && !p.bot;
      const limit = rankedLive ? RANKED_RECONNECT_MS
                    : p.started ? PLAYER_TIMEOUT_MS : LOBBY_TIMEOUT_MS;
      if (now - p.lastSeen > limit) {
        if (rankedLive)
          rankedQuit(room, p, now, "desconectou"); // nao voltou em 60s = quitou
        if (p.sse) { try { p.sse.end(); } catch (e) {} }
        room.players.delete(p.id);
        if (room.marks) room.marks.delete(p.id);
        broadcastEvent(room, { kind: "leave", id: p.id, name: p.name });
      }
    }
    if (room.players.size === 0) {
      // sala vazia NAO morre na hora: fica esperando (amigo digitando o
      // codigo / dono voltando do WhatsApp) e so expira depois do limite
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > EMPTY_ROOM_TTL_MS) rooms.delete(code);
      continue;
    }
    room.emptySince = 0;
    // paredes de gelo derretem depois de 30 s
    if (room.walls) for (const w of [...room.walls.values()])
      if (now >= w.expiresAt) room.walls.delete(w.id);
    if (room.lootBoxes) for (const b of [...room.lootBoxes.values()])
      if (now >= b.expiresAt || !b.items.length) room.lootBoxes.delete(b.id);
    // fila da ranqueada: deu o tempo (ou lotou) = comeca, completando com bots
    if (room.ranked && room.ranked.state === "queue" &&
        now >= room.ranked.queueEndsAt)
      startRanked(room, now);
    tickRankedBots(room, now);
    // respawn (ranqueada nao tem)
    for (const p of room.players.values()) {
      if (!room.ranked && !p.alive && p.respawnAt && now >= p.respawnAt) {
        p.spawnCount++;
        const spawn = SPAWNS[(p.slot + p.spawnCount * 3) % SPAWNS.length];
        p.x = spawn[0]; p.y = 0; p.z = spawn[1]; p.ry = Math.PI;
        p.hp = MAX_HP; p.alive = true; p.respawnAt = 0;
        p.downed = false; p.bleedHp = 0; p.reviveBy = null; p.reviveUntil = 0;
        p.vest = 0; p.helm = 0; p.vestDur = 0; p.helmDur = 0; p.pose = 0; p.drop = 0; p.backpack = 0; p.scope = 0; p.emote = null; p.emoteUntil = 0; // respawn no chao, sem aviao/mochila
        p.armorResetUntil = now + 2000; // ignora nivel velho ainda a caminho
        broadcastEvent(room, { kind: "respawn", id: p.id, name: p.name, x: p.x, z: p.z });
      }
    }
    // dano da zona (igual pra todos, decidido no servidor)
    if (zoneTick) {
      const zone = zoneAt(room, now);
      const dmg = 1.8 + zone.stage * 2.2;
      for (const p of room.players.values()) {
        if (!p.alive || !p.started || p.drop) continue; // no aviao/caindo: sem dano da zona
        if (Math.hypot(p.x - zone.x, p.z - zone.z) > zone.r)
          damage(room, p, dmg, null, "zona", now);
      }
    }
    tickAirdrop(room, now);
    broadcast(room, snapshot(room, now));
  }
}, 100);

/* ---------- HTTP ---------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}
function readBody(req, cb) {
  let size = 0; const chunks = [];
  req.on("data", (c) => {
    size += c.length;
    if (size > 32768) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", () => {
    try { cb(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
    catch (e) { cb(null); }
  });
  req.on("error", () => cb(null));
}
function authPlayer(room, body) {
  if (!room || !body) return null;
  const p = room.players.get(String(body.id || ""));
  if (!p || p.token !== String(body.token || "")) return null;
  return p;
}
function joinResponse(room, p, extra) {
  return {
    ok: true, code: room.code, id: p.id, token: p.token, ...(extra || {}),
    spawn: [p.x, p.z], maxPlayers: MAX_PLAYERS,
    self: { ds: p.drop || 0, started: !!p.started, alive: !!p.alive },
    zone: zoneAt(room, Date.now()),
    plane: publicPlane(room), serverNow: Date.now(), seed: room.seed,
    players: [...room.players.values()].map((p) => publicPlayer(p, Date.now())),
    ranked: publicRanked(room, Date.now())
  };
}

/* ===== EQUIPE da ranqueada (party ate 4, lider convida dentro do jogo) =====
   Party fica na memoria: membros, lider, estado lobby/fila/partida.
   Lider inicia a fila e TODOS entram na mesma sala ranqueada em equipe;
   cada membro busca sua credencial da sala no /api/team/state. */
const parties = new Map(); // code -> party
function partyCode() {
  let code = "";
  do {
    code = "";
    for (let i = 0; i < 4; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  } while (parties.has(code) || rooms.has(code));
  return code;
}
function publicParty(party) {
  const room = party.roomCode ? rooms.get(party.roomCode) : null;
  return {
    code: party.code, state: party.state,
    leaderId: party.leaderKey,
    roomCode: party.roomCode || null,
    ranked: room ? publicRanked(room, Date.now()) : null,
    members: [...party.members.values()].map((m) => ({
      key: m.key, accountId: m.accountId, name: m.name, color: m.color,
      roomPlayerId: m.roomPlayerId || null,
      leader: m.key === party.leaderKey,
      online: Date.now() - m.lastSeen < 20000,
      ranked: m.cosmetics && m.cosmetics.ranked ? m.cosmetics.ranked : null,
      level: m.cosmetics ? m.cosmetics.level : 1
    }))
  };
}
async function makePartyMember(body) {
  const cos = await shop.cosmeticsForSession(body.sessionToken);
  const accountId = cos && cos.accountId ? cos.accountId : null;
  return {
    key: accountId ? "acc-" + accountId
                   : "guest-" + crypto.randomBytes(5).toString("hex"),
    token: crypto.randomBytes(12).toString("hex"),
    accountId, name: cleanName(cos && cos.accountName ? cos.accountName : body.name),
    color: cleanColor(body.color), sessionToken: body.sessionToken || null,
    cosmetics: cos, lastSeen: Date.now(),
    roomPlayerId: null, roomPlayerToken: null
  };
}
function authPartyMember(party, body) {
  if (!party || !body) return null;
  for (const m of party.members.values()) {
    if (body.memberToken && m.token === String(body.memberToken)) return m;
    if (body.sessionToken && m.sessionToken &&
        m.sessionToken === String(body.sessionToken)) return m;
  }
  return null;
}
function newRankedRoom(t, mode) {
  const code = randCode();
  const room = { code, createdAt: t, seed: crypto.randomInt(1e9),
    players: new Map(), walls: new Map(), marks: new Map(),
    plane: makePlaneRoute(), emptySince: 0,
    ranked: { state:"queue", mode: mode === "equipe" ? "equipe" : "solo",
      matchId:"ranked-" + Date.now().toString(36) + "-" +
        crypto.randomBytes(4).toString("hex"),
      queueEndsAt: t + RANKED_QUEUE_MS, startedAt: 0,
      real:0, bots:0, total:RANKED_TOTAL, alive:0, teams:0, teamsAlive:0 } };
  rooms.set(code, room);
  return room;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const now = Date.now();

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    if (req.headers["if-none-match"] === indexEtag) { res.writeHead(304); return res.end(); }
    const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Encoding": gz ? "gzip" : "identity",
      "Content-Length": gz ? indexGz.length : indexHtml.length,
      "Cache-Control": "no-cache",
      "ETag": indexEtag
    });
    return res.end(gz ? indexGz : indexHtml);
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, rooms: rooms.size,
      rankedQueue: [...rooms.values()].filter((r) => r.ranked && r.ranked.state === "queue").length,
      loja: shop.configured && !shop.maintenance ? "ativa" : "manutencao" });
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    const room = rooms.get(cleanCode(url.searchParams.get("code")));
    const p = authPlayer(room, { id: url.searchParams.get("id"), token: url.searchParams.get("token") });
    if (!room || !p) return sendJson(res, 404, { ok: false, error: "sala_ou_jogador_nao_encontrado" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write("retry: 2000\n\n");
    if (p.sse) { try { p.sse.end(); } catch (e) {} }
    p.sse = res;
    p.lastSeen = now;
    p.disconnectedAt = 0;
    sseSend(p, snapshot(room, now));
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 15000);
    req.on("close", () => {
      clearInterval(hb);
      if (p.sse === res) {
        p.sse = null;
        /* caiu a conexao: comeca a contar os 60s pra reconectar
           sem punicao (o lastSeen para de atualizar sem estado) */
        if (room.ranked && room.ranked.state === "playing" && p.alive && !p.bot)
          p.disconnectedAt = Date.now();
      }
    });
    return;
  }

  if (req.method !== "POST") return sendJson(res, 404, { ok: false, error: "nao_encontrado" });

  readBody(req, async (body) => {
    if (!body) return sendJson(res, 400, { ok: false, error: "pedido_invalido" });
    const t = Date.now();

    if (shop.isShopRoute(url.pathname)) {
      const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?")
        .split(",")[0].trim();
      try {
        const out = await shop.handle(url.pathname, body, ip);
        return sendJson(res, 200, out);
      } catch (e) {
        return sendJson(res, e.status || 500,
          { ok: false, error: "loja", message: e.message || "Erro na loja." });
      }
    }


    if (url.pathname === "/api/ranked/queue") {
      /* Fila publica da ranqueada: junta quem esta procurando partida
         (ate 14 reais); com codigo, entra na fila do amigo. Deu o
         tempo da fila, comeca completando com bots do servidor. */
      let room = null;
      const wantCode = cleanCode(body.code);
      if (wantCode) {
        room = rooms.get(wantCode);
        if (!room || !room.ranked || room.ranked.mode === "equipe")
          return sendJson(res, 404, { ok: false, error: "sala_nao_encontrada" });
        if (room.ranked.state !== "queue")
          return sendJson(res, 409, { ok: false, error: "partida_comecou" });
        if ([...room.players.values()].filter((p) => !p.bot).length >= RANKED_TOTAL)
          return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      } else {
        for (const r of rooms.values()) {
          if (!r.ranked || r.ranked.state !== "queue" ||
              r.ranked.mode === "equipe") continue;
          const humans = [...r.players.values()].filter((p) => !p.bot).length;
          if (humans >= RANKED_TOTAL) continue;
          if (!room || humans > [...room.players.values()].filter((p) => !p.bot).length)
            room = r;
        }
        if (!room) {
          if (rooms.size >= MAX_ROOMS)
            return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
          room = newRankedRoom(t, "solo");
        }
      }
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      room.players.set(p.id, p);
      broadcastEvent(room, { kind:"join", id:p.id, name:p.name,
                             ranked:publicRanked(room, t) }, p.id);
      const humansNow = [...room.players.values()].filter((x) => !x.bot).length;
      if (humansNow >= RANKED_TOTAL) startRanked(room, t); // lotou: comeca ja
      else if (humansNow >= 8)
        room.ranked.queueEndsAt = Math.min(room.ranked.queueEndsAt, t + 3000);
      else if (humansNow >= 4)
        room.ranked.queueEndsAt = Math.min(room.ranked.queueEndsAt, t + 5000);
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/create") {
      if (rooms.size >= MAX_ROOMS) {
        // cheio de salas vazias esperando? libera a vazia mais antiga
        let oldest = null;
        for (const r of rooms.values())
          if (r.players.size === 0 && (!oldest || (r.emptySince || 0) < (oldest.emptySince || 0))) oldest = r;
        if (oldest) rooms.delete(oldest.code);
        else return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
      }
      const code = randCode();
      const room = { code, createdAt: t, seed: crypto.randomInt(1e9), players: new Map(),
                     walls: new Map(), marks: new Map(), plane: makePlaneRoute(), emptySince: 0 };
      rooms.set(code, room);
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      room.players.set(p.id, p);
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/join") {
      const code = cleanCode(body.code);
      const room = rooms.get(code);
      if (!room) return sendJson(res, 404, { ok: false, error: "sala_nao_encontrada" });
      if (room.ranked && room.ranked.state !== "queue")
        return sendJson(res, 409, { ok: false, error: "partida_comecou" });
      if (room.players.size >= MAX_PLAYERS) return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      if (room.players.size === 0 && !room.ranked) resetRoomFresh(room, t); // sala estava esperando vazia
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      room.players.set(p.id, p);
      broadcastEvent(room, { kind: "join", id: p.id, name: p.name }, p.id);
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/reconnect") {
      // voltou do WhatsApp / recarregou a pagina: mesmo id+token = mesmo
      // jogador, sem duplicar. Se ja caiu por timeout mas a sala vive,
      // entra de novo na mesma sala (codigo continua valendo).
      const room = rooms.get(cleanCode(body.code));
      if (!room) return sendJson(res, 404, { ok: false, error: "sala_nao_encontrada" });
      const existing = authPlayer(room, body);
      if (existing) {
        existing.lastSeen = t;
        existing.disconnectedAt = 0; // voltou a tempo: sem punicao
        room.emptySince = 0;
        return sendJson(res, 200, joinResponse(room, existing, { reconnected: true }));
      }
      if (room.ranked && room.ranked.state !== "queue")
        return sendJson(res, 409, { ok: false, error: "partida_comecou" });
      if (room.players.size >= MAX_PLAYERS)
        return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      if (room.players.size === 0 && !room.ranked) resetRoomFresh(room, t);
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      room.players.set(p.id, p);
      broadcastEvent(room, { kind: "join", id: p.id, name: p.name }, p.id);
      return sendJson(res, 200, joinResponse(room, p, { reconnected: true, rejoined: true }));
    }

    if (url.pathname.startsWith("/api/team/")) {
      if (url.pathname === "/api/team/create") {
        if (parties.size >= MAX_ROOMS)
          return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
        const member = await makePartyMember(body);
        const party = { code: partyCode(), leaderKey: member.key,
          members: new Map([[member.key, member]]), state: "lobby",
          roomCode: null, createdAt: t, lastSeen: t };
        parties.set(party.code, party);
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key, memberToken: member.token });
      }
      const party = parties.get(cleanCode(body.code));
      if (!party) return sendJson(res, 404, { ok: false, error: "equipe_nao_encontrada" });
      party.lastSeen = t;
      if (url.pathname === "/api/team/join") {
        if (party.state !== "lobby")
          return sendJson(res, 409, { ok: false, error: "equipe_na_fila" });
        const member = await makePartyMember(body);
        const existing = party.members.get(member.key);
        if (existing) {
          if (!body.sessionToken || existing.sessionToken !== String(body.sessionToken))
            return sendJson(res, 409, { ok: false, error: "ja_na_equipe" });
          existing.lastSeen = t;
          return sendJson(res, 200, { ok: true, party: publicParty(party),
            memberKey: existing.key, memberToken: existing.token });
        }
        if (party.members.size >= 4)
          return sendJson(res, 409, { ok: false, error: "equipe_cheia" });
        party.members.set(member.key, member);
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key, memberToken: member.token });
      }
      const member = authPartyMember(party, body);
      if (!member) return sendJson(res, 403, { ok: false, error: "sem_acesso_equipe" });
      member.lastSeen = t;
      if (url.pathname === "/api/team/state") {
        const room = party.roomCode ? rooms.get(party.roomCode) : null;
        if (room && room.ranked && room.ranked.state === "finished") {
          /* partida acabou: equipe volta pro lobby pra jogar outra */
          party.state = "lobby"; party.roomCode = null;
          for (const m of party.members.values()) {
            m.roomPlayerId = null; m.roomPlayerToken = null;
          }
        } else if (room && room.ranked && room.ranked.state === "playing")
          party.state = "playing";
        let join = null;
        if (room && member.roomPlayerId) {
          const rp = room.players.get(member.roomPlayerId);
          if (rp) join = joinResponse(room, rp, { team: party.code });
        }
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key, join });
      }
      if (url.pathname === "/api/team/leave") {
        const room = party.roomCode ? rooms.get(party.roomCode) : null;
        if (room && member.roomPlayerId && room.ranked &&
            room.ranked.state === "playing") {
          const rp = room.players.get(member.roomPlayerId);
          if (rp) rankedQuit(room, rp, t, "saiu"); // quitou: so ele perde
          room.players.delete(member.roomPlayerId);
        } else if (room && member.roomPlayerId &&
            room.ranked && room.ranked.state === "queue")
          room.players.delete(member.roomPlayerId);
        party.members.delete(member.key);
        if (!party.members.size) parties.delete(party.code);
        else if (party.leaderKey === member.key)
          party.leaderKey = [...party.members.keys()][0];
        return sendJson(res, 200, { ok: true,
          party: parties.has(party.code) ? publicParty(party) : null });
      }
      if (url.pathname === "/api/team/reset") {
        /* lider cancela a fila: todo mundo volta pro lobby da equipe */
        if (party.leaderKey !== member.key)
          return sendJson(res, 403, { ok: false, error: "so_lider" });
        const room = party.roomCode ? rooms.get(party.roomCode) : null;
        if (room && room.ranked && room.ranked.state === "queue")
          for (const m of party.members.values())
            if (m.roomPlayerId) room.players.delete(m.roomPlayerId);
        party.state = "lobby"; party.roomCode = null;
        for (const m of party.members.values()) {
          m.roomPlayerId = null; m.roomPlayerToken = null;
        }
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/kick") {
        if (party.leaderKey !== member.key || party.state !== "lobby")
          return sendJson(res, 403, { ok: false, error: "so_lider" });
        const targetKey = String(body.targetKey || "");
        if (targetKey && targetKey !== member.key) party.members.delete(targetKey);
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/start") {
        if (party.leaderKey !== member.key)
          return sendJson(res, 403, { ok: false, error: "so_lider_inicia" });
        if (party.state !== "lobby")
          return sendJson(res, 409, { ok: false, error: "equipe_na_fila" });
        /* sala de equipe com espaco pra party inteira (sem separar) */
        let room = null;
        for (const r of rooms.values()) {
          if (!r.ranked || r.ranked.state !== "queue" ||
              r.ranked.mode !== "equipe") continue;
          const humans = [...r.players.values()].filter((x) => !x.bot).length;
          if (humans + party.members.size <= RANKED_TOTAL) { room = r; break; }
        }
        if (!room) {
          if (rooms.size >= MAX_ROOMS)
            return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
          room = newRankedRoom(t, "equipe");
        } else {
          room.ranked.queueEndsAt = Math.max(room.ranked.queueEndsAt,
            Math.min(t + RANKED_QUEUE_MS, t + 8000));
        }
        for (const m of party.members.values()) {
          const p = newPlayer(room, m.name, m.color);
          p.sessionToken = m.sessionToken;
          if (m.cosmetics) p.cosmetics = m.cosmetics;
          p.teamId = "party-" + party.code;
          room.players.set(p.id, p);
          m.roomPlayerId = p.id; m.roomPlayerToken = p.token;
        }
        party.state = "queue";
        party.roomCode = room.code;
        broadcastEvent(room, { kind:"join", id:member.key,
          name:member.name, ranked:publicRanked(room, t) });
        const humansNow = [...room.players.values()].filter((x) => !x.bot).length;
        if (humansNow >= RANKED_TOTAL) startRanked(room, t);
        else if (humansNow >= 8)
          room.ranked.queueEndsAt = Math.min(room.ranked.queueEndsAt, t + 3000);
        else if (humansNow >= 4)
          room.ranked.queueEndsAt = Math.min(room.ranked.queueEndsAt, t + 5000);
        const me = room.players.get(member.roomPlayerId);
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key,
          join: me ? joinResponse(room, me, { team: party.code }) : null });
      }
      return sendJson(res, 404, { ok: false, error: "nao_encontrado" });
    }

    const room = rooms.get(cleanCode(body.code));
    const p = authPlayer(room, body);
    if (!room || !p) return sendJson(res, 404, { ok: false, error: "sala_ou_jogador_nao_encontrado" });
    p.lastSeen = t;
    p.disconnectedAt = 0;

    if (url.pathname === "/api/ping") {
      // sinal de vida do lobby/espera (lastSeen ja atualizado acima)
      return sendJson(res, 200, { ok: true, players: room.players.size, serverNow: t });
    }

    if (url.pathname === "/api/room-cosmetics") {
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      p.cosmetics = cos || { skin: null, gun: null, guns: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null };
      if (body.sessionToken) p.sessionToken = body.sessionToken;
      // troca de nome no perfil reflete na sala na hora (snapshot leva o nome)
      if (typeof body.name === "string" && body.name.trim())
        p.name = cleanName(body.name);
      return sendJson(res, 200, { ok: true, cosmetics: p.cosmetics, name: p.name });
    }

    if (url.pathname === "/api/plane-start") {
      // primeiro a jogar liga o relogio do aviao; os outros pegam a mesma rota.
      // quem chama depois do voo recebe a rota vencida e nasce no chao.
      if (!room.plane) room.plane = makePlaneRoute();
      if (!room.plane.startAt) room.plane.startAt = t + PLANE_DELAY_MS;
      const route = room.plane;
      const elapsed = (t - route.startAt) / 1000;
      const flying = elapsed < route.dur - 0.2;
      if (flying && !(p.started && !p.drop)) {
        /* entrou no comeco / atrasado mas com o aviao voando: cai dele */
        p.drop = 1; p.y = PLANE_Y - 1.2; p.grounded = false;
        const pp = planePosAt(route, Math.max(0, elapsed / route.dur));
        p.x = pp.x; p.z = pp.z;
      } else if (!flying && p.drop === 1) p.drop = 0;
      return sendJson(res, 200, { ok: true, plane: publicPlane(room),
        serverNow: t, ds: p.drop || 0, started: !!p.started });
    }

    if (url.pathname === "/api/state") {
      if (t - p.lastStateAt < 45) return sendJson(res, 200, { ok: true, throttled: true });
      p.lastStateAt = t;
      const s = body.s || {};
      p.drop = p.alive ? cleanDrop(s.ds) : 0;
      if (p.drop === 1) {
        const rt = room.plane;
        const flying = rt && rt.startAt &&
          (t - rt.startAt) / 1000 < rt.dur;
        if (!flying || (p.started && p._landedOnce)) p.drop = 0;
      }
      if (p.drop === 0 && p.started) p._landedOnce = true;
      if (p.alive) { // morto nao anda: servidor manda na posicao ate o respawn
        const lim = p.drop ? MAP_HALF + 160 : MAP_HALF; // rota do aviao passa da borda
        p.x = clamp(s.x, -lim, lim);
        p.y = clamp(s.y, 0, 110);
        p.z = clamp(s.z, -lim, lim);
        p.ry = clamp(s.ry, -Math.PI * 2, Math.PI * 2);
      }
      if (WEAPONS.includes(s.w)) p.weapon = s.w;
      p.scope = [2, 4].includes(Number(s.sc)) &&
        ["rifle", "fuzil", "mp40", "ump", "scar", "uzi"].includes(p.weapon)
        ? Number(s.sc) : 0;
      if (p.alive && t >= (p.armorResetUntil || 0)) {
        for (const [kind, lvRaw, durRaw] of
             [["vest", s.cv, s.cvd], ["helm", s.ch, s.chd]]) {
          const lv = cleanArmorLevel(lvRaw);
          const durKey = kind + "Dur";
          if (lv !== (p[kind] || 0)) {
            p[kind] = lv;
            p[durKey] = armorMaxDur(kind, lv); // pegou outro: vem inteiro
          } else if (lv > 0) {
            const claimed = clamp(durRaw, 0, armorMaxDur(kind, lv));
            /* mesmo nivel: so aceita durabilidade maior se o atual ja
               estava gasto (<35%) = trocou por um novo do mesmo nivel */
            if (claimed > (p[durKey] || 0) &&
                (p[durKey] || 0) < armorMaxDur(kind, lv) * 0.35)
              p[durKey] = claimed;
          }
        }
        p.backpack = cleanArmorLevel(s.bp);
        if (p.backpack > 3) p.backpack = 3;
      }
      if (p.alive && s.inv) p.inv = cleanInv(s.inv);
      p.speed = p.downed ? Math.min(1.6, clamp(s.sp, 0, 40)) : clamp(s.sp, 0, 40);
      p.pose = p.downed ? 2 : (p.alive ? cleanPose(s.ps) : 0);
      p.grounded = !!s.g;
      p.firing = !!s.f;
      // andou/atirar/agachou/deitou/pulou/caiu do aviao: animacao cancela
      if (p.emote && (p.speed > 1.2 || p.firing || p.pose !== 0 || p.drop || !p.grounded))
        clearEmote(room, p, true);
      p.started = true;
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/leave") {
      let quitInfo = null;
      if (room.ranked && room.ranked.state === "playing" && p.alive && !p.bot)
        quitInfo = rankedQuit(room, p, t, "saiu"); // quitou vivo = perde ponto
      if (p.sse) { try { p.sse.end(); } catch (e) {} }
      room.players.delete(p.id);
      if (room.marks) room.marks.delete(p.id);
      broadcastEvent(room, { kind: "leave", id: p.id, name: p.name });
      // sala vazia fica viva por EMPTY_ROOM_TTL_MS (amigo ainda pode entrar
      // com o codigo / dono pode reconectar); a limpeza expira depois
      if (room.players.size === 0 && !room.emptySince) room.emptySince = t;
      return sendJson(res, 200, { ok: true, quit: !!quitInfo,
        place: quitInfo ? quitInfo.place : null,
        penalty: quitInfo ? quitInfo.penalty : 0 });
    }

    if (url.pathname === "/api/event") {
      const ev = body.ev || {};

      if (ev.kind === "mark") {
        // marcacao no mapa: 1 pino por jogador, compartilhado com a sala.
        // Pode marcar do aviao/caindo; coordenadas presas no mapa e
        // ritmo limitado pra ninguem floodar a sala de pinos.
        if (!p.started) return sendJson(res, 200, { ok: true, ignored: true });
        if (t - p.lastMarkAt < MARK_RATE_MS)
          return sendJson(res, 200, { ok: true, throttled: true });
        p.lastMarkAt = t;
        if (!room.marks) room.marks = new Map();
        if (ev.clear) {
          room.marks.delete(p.id);
          broadcastEvent(room, { kind: "mark", id: p.id, name: p.name, clear: true }, p.id);
          return sendJson(res, 200, { ok: true, clear: true });
        }
        const mark = { id: p.id, name: p.name,
          x: r2(clamp(ev.x, -MAP_HALF, MAP_HALF)),
          z: r2(clamp(ev.z, -MAP_HALF, MAP_HALF)), at: t };
        room.marks.set(p.id, mark);
        broadcastEvent(room, { kind: "mark", ...mark }, p.id);
        return sendJson(res, 200, { ok: true, mark });
      }

      if (ev.kind === "emote") {
        if (!ev.emote) { // cancelar: sempre vale (andar/atirar/dano no cliente)
          clearEmote(room, p, true);
          return sendJson(res, 200, { ok: true, emote: null });
        }
        const dur = EMOTES[String(ev.emote)];
        if (!dur) return sendJson(res, 400, { ok: false, error: "emote_invalido" });
        // nao danca morto, no aviao/caindo, agachado/deitado nem andando
        if (!p.alive || !p.started || p.drop || p.pose !== 0 || p.speed > 1.6)
          return sendJson(res, 200, { ok: true, ignored: true });
        if (t - p.lastEmoteAt < EMOTE_RATE_MS)
          return sendJson(res, 200, { ok: true, throttled: true });
        p.lastEmoteAt = t;
        p.emote = String(ev.emote);
        p.emoteUntil = t + dur;
        broadcastEvent(room, { kind: "emote", id: p.id, name: p.name,
                               emote: p.emote, dur }, p.id);
        return sendJson(res, 200, { ok: true, emote: p.emote, dur });
      }

      if (!p.alive || !p.started) return sendJson(res, 200, { ok: true, ignored: true });

      if (ev.kind === "revive") {
        const target = room.players.get(String(ev.target || ""));
        if (p.downed || !target || !target.alive || !target.downed ||
            teamKeyOf(target) !== teamKeyOf(p) ||
            Math.hypot(target.x - p.x, target.z - p.z) > 3.6)
          return sendJson(res, 200, { ok: true, ignored: true });
        if (!target.reviveBy) {
          target.reviveBy = p.id;
          target.reviveUntil = t + 4000;
          broadcastEvent(room, { kind:"revive_start", id:target.id,
                                 byId:p.id, byName:p.name });
        }
        return sendJson(res, 200, { ok: true, reviveUntil: target.reviveUntil,
                                    serverNow: t });
      }
      if (p.downed && ["shot","melee","boom","heal","iceplace","hit"]
          .includes(ev.kind))
        return sendJson(res, 200, { ok: true, ignored: true, downed: true });

      if (p.drop) return sendJson(res, 200, { ok: true, ignored: true }); // no aviao/caindo nao atira nem usa item

      // atirar/bater/granada/curar cancela a propria animacao na hora
      if (ev.kind === "shot" || ev.kind === "melee" || ev.kind === "boom" || ev.kind === "heal")
        clearEmote(room, p, true);

      if (ev.kind === "melee") {
        if (t - p.lastMeleeAt < MELEE_RATE_MS)
          return sendJson(res, 200, { ok: true, throttled: true });
        const target = room.players.get(String(ev.target || ""));
        if (!target || target.id === p.id || !target.alive || !target.started || target.drop)
          return sendJson(res, 200, { ok: true, ignored: true });
        const punch = !!ev.punch || p.weapon === "maos";
        const dist = Math.hypot(target.x - p.x, target.z - p.z);
        if (dist > (punch ? PUNCH_RANGE : MELEE_RANGE))
          return sendJson(res, 200, { ok: true, ignored: true });
        p.lastMeleeAt = t;
        const applied = damage(room, target, punch ? PUNCH_DMG : MELEE_DMG,
                               p, punch ? "soco" : "bastao", t);
        broadcastEvent(room, { kind: "melee", id: p.id, target: target.id,
                               punch: punch ? 1 : 0,
                               dmg: Math.round(applied) }, p.id);
        return sendJson(res, 200, { ok: true, dmg: Math.round(applied),
          killed: !target.alive, downed: !!target.downed,
          targetHp: Math.max(0, Math.ceil(target.downed ? target.bleedHp : target.hp)) });
      }

      if (ev.kind === "loot_take") {
        const box = room.lootBoxes && room.lootBoxes.get(String(ev.box || ""));
        if (!box || t >= box.expiresAt)
          return sendJson(res, 200, { ok: false, error: "caixa_sumiu" });
        if (Math.hypot(box.x - p.x, box.z - p.z) > 7)
          return sendJson(res, 200, { ok: false, error: "longe" });
        const idx = box.items.findIndex((it) => it.iid === String(ev.iid || ""));
        if (idx < 0) return sendJson(res, 200, { ok: false, error: "ja_pegaram" });
        const item = box.items.splice(idx, 1)[0]; // quem pegar primeiro leva
        if (!box.items.length) room.lootBoxes.delete(box.id);
        broadcastEvent(room, { kind: "loot_update", box: publicLootBox(box, t) });
        return sendJson(res, 200, { ok: true, item, box: publicLootBox(box, t) });
      }

      if (ev.kind === "shot") {
        if (p.weapon === "bastao" || p.weapon === "maos")
          return sendJson(res, 200, { ok: true, ignored: true });
        const shotWeapon = WEAPONS.includes(ev.weapon) ? ev.weapon : p.weapon;
        if (t - p.lastShotAt < shotMinIntervalMs(p, shotWeapon))
          return sendJson(res, 200, { ok: true, throttled: true });
        p.lastShotAt = t;
        const pts = Array.isArray(ev.to) ? ev.to.slice(0, 6) : [];
        broadcastEvent(room, {
          kind: "shot", id: p.id, weapon: WEAPONS.includes(ev.weapon) ? ev.weapon : p.weapon,
          // skin da arma vem da conta (cosmetics do servidor), nunca do
          // cliente: os outros veem o rastro da bala na cor da skin
          gun: gunSkinFor(p, WEAPONS.includes(ev.weapon) ? ev.weapon : p.weapon),
          from: [clamp(ev.from && ev.from[0], -MAP_HALF, MAP_HALF), clamp(ev.from && ev.from[1], 0, 30), clamp(ev.from && ev.from[2], -MAP_HALF, MAP_HALF)],
          to: pts.map((q) => [clamp(q && q[0], -MAP_HALF - 60, MAP_HALF + 60), clamp(q && q[1], 0, 40), clamp(q && q[2], -MAP_HALF - 60, MAP_HALF + 60)])
        }, p.id);
        return sendJson(res, 200, { ok: true });
      }

      if (ev.kind === "hit") {
        if (p.weapon === "maos") // maos vazias nao acertam tiro
          return sendJson(res, 200, { ok: true, ignored: true });
        const target = room.players.get(String(ev.target || ""));
        if (!target || target.id === p.id || !target.alive || !target.started || target.drop)
          return sendJson(res, 200, { ok: true, ignored: true });
        const dist = Math.hypot(target.x - p.x, target.z - p.z);
        if (dist > (WEAPON_MAX_RANGE[ev.weapon] || 245))
          return sendJson(res, 200, { ok: true, ignored: true });
        p.hitWindow = p.hitWindow.filter((ts) => t - ts < 1000);
        if (p.hitWindow.length >= 30) // Uzi/MP40 rajada + bagos da escopeta
          return sendJson(res, 200, { ok: true, throttled: true });
        p.hitWindow.push(t);
        const maxDmg = (WEAPON_MAX_DMG[ev.weapon] || 88) *
          (1 + 0.05 * (gunAttrsFor(p, ev.weapon).dano || 0));
        const dmg = clamp(ev.dmg, 1, maxDmg);
        const applied = damage(room, target, dmg, p, ev.head ? "cabeca" : "tiro", t,
                               { head: !!ev.head });
        broadcastEvent(room, { kind: "hit", id: p.id, target: target.id, dmg: Math.round(applied), head: !!ev.head }, p.id);
        return sendJson(res, 200, { ok: true, dmg: Math.round(applied),
          head: !!ev.head, killed: !target.alive, downed: !!target.downed,
          targetHp: Math.max(0, Math.ceil(target.downed ? target.bleedHp : target.hp)) });
      }

      if (ev.kind === "iceplace") {
        if (t - p.lastIceAt < 400) return sendJson(res, 200, { ok: false, error: "gelo_rapido_demais" });
        const wx = clamp(ev.x, -MAP_HALF + 2, MAP_HALF - 2);
        const wz = clamp(ev.z, -MAP_HALF + 2, MAP_HALF - 2);
        if (Math.hypot(wx - p.x, wz - p.z) > 4.5)
          return sendJson(res, 200, { ok: false, error: "gelo_longe" });
        if (!room.walls) room.walls = new Map();
        const mine = [...room.walls.values()].filter((w) => w.ownerId === p.id).length;
        if (mine >= ICE_MAX_PER_PLAYER || room.walls.size >= ICE_MAX_ROOM)
          return sendJson(res, 200, { ok: false, error: "gelo_limite" });
        p.lastIceAt = t;
        const wall = { id: crypto.randomBytes(6).toString("hex"), ownerId: p.id,
          x: wx, z: wz, ry: clamp(ev.ry, -Math.PI * 2, Math.PI * 2),
          hp: ICE_HP, expiresAt: t + ICE_TTL_MS };
        room.walls.set(wall.id, wall);
        return sendJson(res, 200, { ok: true, wall: publicWall(wall, t) });
      }

      if (ev.kind === "icehit") {
        const wall = room.walls && room.walls.get(String(ev.wallId || ""));
        if (!wall) return sendJson(res, 200, { ok: true, ignored: true });
        if (Math.hypot(wall.x - p.x, wall.z - p.z) > 245)
          return sendJson(res, 200, { ok: true, ignored: true });
        damageWall(room, wall, clamp(ev.dmg, 1, 200));
        return sendJson(res, 200, { ok: true, wallHp: Math.max(0, Math.ceil(wall.hp)) });
      }

      if (ev.kind === "boom") {
        if (t - p.lastBoomAt < 600) return sendJson(res, 200, { ok: true, throttled: true });
        p.lastBoomAt = t;
        const bx = clamp(ev.x, -MAP_HALF, MAP_HALF), by = clamp(ev.y, 0, 30), bz = clamp(ev.z, -MAP_HALF, MAP_HALF);
        broadcastEvent(room, { kind: "boom", id: p.id, x: bx, y: by, z: bz }, p.id);
        // explosao danifica paredes de gelo perto (protecao usa as de antes)
        const wallsBefore = room.walls ? [...room.walls.values()] : [];
        for (const w of wallsBefore) {
          const wd = Math.hypot(w.x - bx, w.z - bz);
          if (wd <= 8) damageWall(room, w, (25 + 145 * (1 - wd / 8)) * 1.6);
        }
        for (const other of room.players.values()) {
          if (!other.alive || !other.started || other.drop) continue;
          const dist = Math.hypot(other.x - bx, other.z - bz);
          // parede de gelo entre a explosao e o jogador protege
          if (dist > 2.2 &&
              wallsBefore.some((w) => segmentHitsWall(bx, bz, other.x, other.z, w)))
            continue;
          if (other.id === p.id) {
            if (dist < 3.6) {
              const selfDmg = 65 * (1 - dist / 3.6);
              if (selfDmg > 4) damage(room, other, selfDmg, p, "granada", t, { from: [bx, bz] });
            }
          } else if (dist <= 8) {
            damage(room, other, 25 + 145 * (1 - dist / 8), p, "granada", t, { from: [bx, bz] });
          }
        }
        return sendJson(res, 200, { ok: true });
      }

      if (ev.kind === "heal") {
        if (t - p.lastHealAt < 1000) return sendJson(res, 200, { ok: true, throttled: true });
        p.lastHealAt = t;
        p.hp = Math.min(MAX_HP, p.hp + 100);
        broadcastEvent(room, { kind: "heal", id: p.id }, p.id);
        broadcastEvent(room, { kind:"hp", id:p.id, hp:Math.ceil(p.hp),
                               alive:true, downed:false });
        return sendJson(res, 200, { ok: true, hp: Math.ceil(p.hp) });
      }

      return sendJson(res, 400, { ok: false, error: "evento_desconhecido" });
    }

    return sendJson(res, 404, { ok: false, error: "nao_encontrado" });
  });
});

server.listen(PORT, () => {
  console.log("Zona de Fogo 3D online na porta " + PORT +
    " | loja: " + (shop.maintenance ? "MANUTENCAO (" + shop.maintenance + ")" : "ativa (" + shop.kind + ")") +
    " (pagina " + Math.round(indexHtml.length / 1024) + " KB, gzip " +
    Math.round(indexGz.length / 1024) + " KB)");
});
