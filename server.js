"use strict";
/* Zona de Fogo 3D — servidor online (salas com codigo, ate 14 jogadores)
   Node puro, zero dependencias: HTTP + SSE (servidor -> jogador) + POST (jogador -> servidor).
   Salas ficam na memoria; sem banco de dados. Porta pela variavel PORT. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { createShop, rankedDelta, rankFromPoints } = require("./shop");
const shop = createShop(process.env);

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 14; // sala online ate 14 (igual ao solo: maximo 14 no mapa)
/* RANQUEADA online: fila publica junta players reais ate 14; se
   demorar, completa com bots DO SERVIDOR (iguais pra todos). */
const RANKED_TOTAL = 14;
const RANKED_QUEUE_MS = parseInt(process.env.RANKED_QUEUE_MS || "15000", 10);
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
const PLANE_Y = 84, PLANE_DUR_MS = 22600, PLANE_DELAY_MS = 4000;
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
const HOUSE_SPOTS = (() => {
  const spots = [[-24,54],[-28,-30],[30,-28],[-56,-56],[56,-58],[-98,-30],
    [98,-32],[-32,-98],[34,-100],[100,-100],[30,32],[-56,58],[58,56],
    [-98,32],[98,34],[-34,100],[36,102],[-100,100],[100,100]];
  [[-196,-196],[196,-196],[-196,196],[196,196],[36,-200],[36,200],
   [-200,36],[200,36]].forEach((v, vi) => {
    [[-24,-19],[24,-19],[-24,21],[24,21],[0,-38],[0,40]].forEach((o) => {
      spots.push(vi >= 6 ? [v[0] + o[1], v[1] + o[0]] : [v[0] + o[0], v[1] + o[1]]);
    });
  });
  return spots;
})();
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
function startRanked(room, now) {
  const r = room.ranked;
  if (!r || r.state !== "queue") return;
  const humans = [...room.players.values()].filter((p) => !p.bot);
  r.real = humans.length;
  const diff = rankedBotDifficulty(room);
  r.botAim = diff.aim; r.botDmg = diff.dmg;
  const weapons = ["rifle","mp40","ump","scar","uzi","fuzil","escopeta","rifle","scar","mp40"];
  let bi = 0;
  while (room.players.size < RANKED_TOTAL) {
    const bot = newPlayer(room, RANKED_BOT_NAMES[bi % RANKED_BOT_NAMES.length],
      [0x2e9bff,0x37d67a,0xff4757,0xb45cff,0x17c3c3,0xffd23e][bi % 6]);
    bot.bot = true;
    bot.started = true;
    bot.weapon = weapons[bi % weapons.length];
    const ang = Math.random() * Math.PI * 2, rad = 70 + Math.random() * 170;
    bot.x = clamp(Math.sin(ang) * rad, -MAP_HALF + 16, MAP_HALF - 16);
    bot.z = clamp(Math.cos(ang) * rad, -MAP_HALF + 16, MAP_HALF - 16);
    bot.aiTx = bot.x; bot.aiTz = bot.z;
    bot.aiThinkAt = now + Math.random() * 2000;
    bot.aiShotAt = now + 2500 + Math.random() * 3000;
    bot.cosmetics = { skin:null, gun:null, guns:{}, title:null,
      level:20 + ((Math.random() * 60) | 0), influencer:false,
      nameColor:null, ranked:rankFromPoints(1000 + ((Math.random() * 1600) | 0)) };
    room.players.set(bot.id, bot);
    bi++;
  }
  r.bots = bi;
  r.total = room.players.size;
  r.alive = r.total;
  r.state = "playing";
  r.startedAt = now;
  room.createdAt = now;              // zona comeca junto da partida
  room.plane = makePlaneRoute();
  room.plane.startAt = now + PLANE_DELAY_MS;
  room.air = null;
  broadcastEvent(room, { kind:"ranked_start", ranked:publicRanked(room, now),
                         plane:publicPlane(room), seed:room.seed });
}
function awardRanked(room, p, place, now) {
  const r = room.ranked;
  if (!r || p.bot || p.rankedAwarded) return;
  p.rankedAwarded = true;
  p.place = place;
  const seconds = Math.max(0, Math.floor((now - (r.startedAt || now)) / 1000));
  const base = { kind:"ranked_result", place, kills:p.kills, capas:p.capas || 0,
                 total:r.total, real:r.real, bots:r.bots, seconds,
                 matchId:r.matchId };
  shop.applyRankedOnline(p.sessionToken,
    { matchId:r.matchId, place, kills:p.kills, capas:p.capas || 0, seconds })
    .then((res) => {
      sseSend(p, { type:"event", ev:Object.assign(base,
        { result:res || null, guest:!res }) });
    })
    .catch(() => sseSend(p, { type:"event", ev:Object.assign(base,
      { result:null, guest:true }) }));
}
function rankedOnDeath(room, victim, now) {
  const r = room.ranked;
  if (!r || r.state !== "playing" || victim.place) return;
  const place = Math.max(1, r.alive || 1);
  victim.place = place;
  r.alive = Math.max(0, (r.alive || 1) - 1);
  awardRanked(room, victim, place, now);
  const alive = [...room.players.values()].filter((p) => p.alive);
  if (alive.length === 1) {
    const winner = alive[0];
    winner.place = 1;
    r.alive = 1;
    r.state = "finished";
    awardRanked(room, winner, 1, now);
    broadcastEvent(room, { kind:"ranked_end", winnerId:winner.id,
                           winnerName:winner.name, ranked:publicRanked(room, now) });
  } else if (alive.length === 0) {
    r.state = "finished";
    broadcastEvent(room, { kind:"ranked_end", winnerId:null,
                           winnerName:null, ranked:publicRanked(room, now) });
  }
}
/* Bots da ranqueada: andam pelo mapa (puxando pra zona), atiram em
   quem chegar perto. Dano/morte/colocacao decididos aqui. */
function tickRankedBots(room, now) {
  const r = room.ranked;
  if (!r || r.state !== "playing") return;
  const zone = zoneAt(room, now);
  for (const bot of room.players.values()) {
    if (!bot.bot || !bot.alive) continue;
    if (now >= (bot.aiThinkAt || 0)) {
      bot.aiThinkAt = now + 1800 + Math.random() * 2600;
      const ang = Math.random() * Math.PI * 2;
      const rad = Math.random() * Math.max(18, Math.min(zone.r, 200) * 0.72);
      bot.aiTx = clamp(zone.x + Math.sin(ang) * rad, -MAP_HALF + 12, MAP_HALF - 12);
      bot.aiTz = clamp(zone.z + Math.cos(ang) * rad, -MAP_HALF + 12, MAP_HALF - 12);
    }
    const dx = (bot.aiTx || 0) - bot.x, dz = (bot.aiTz || 0) - bot.z;
    const distT = Math.hypot(dx, dz);
    if (distT > 3) {
      const sp = 5.4 * 0.1; // tick de 100ms
      bot.x += dx / distT * sp; bot.z += dz / distT * sp;
      bot.ry = Math.atan2(dx, dz);
      bot.speed = 5.4;
    } else bot.speed = 0;
    bot.lastSeen = now;
    if (now < (bot.aiShotAt || 0)) continue;
    let target = null, best = 58;
    for (const other of room.players.values()) {
      if (other.id === bot.id || !other.alive || !other.started || other.drop)
        continue;
      const d = Math.hypot(other.x - bot.x, other.z - bot.z);
      if (d < best) { best = d; target = other; }
    }
    bot.aiShotAt = now + 850 + Math.random() * 750;
    if (!target) continue;
    bot.ry = Math.atan2(target.x - bot.x, target.z - bot.z);
    broadcastEvent(room, { kind:"shot", id:bot.id, weapon:bot.weapon, gun:null,
      from:[r2(bot.x), 1.5, r2(bot.z)],
      to:[[r2(target.x), 1.3, r2(target.z)]] });
    const hitChance = (r.botAim || 0.3) * (best < 16 ? 1.15 : best > 38 ? 0.5 : 0.85);
    if (Math.random() < hitChance) {
      const head = Math.random() < 0.12;
      damage(room, target, (7 + Math.random() * 11) * (r.botDmg || 1),
             bot, head ? "cabeca" : "tiro", now, { head });
    }
  }
}
function killPlayer(room, victim, killer, cause, now, head) {
  if (!victim.alive) return;
  clearEmote(room, victim, true); // morto nao danca
  victim.alive = false;
  victim.hp = 0;
  victim.drop = 0;
  victim.deaths++;
  victim.respawnAt = room.ranked ? 0 : now + 4000; // ranqueada: sem respawn
  if (killer && killer.id !== victim.id) {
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
    head: !!head
  });
  rankedOnDeath(room, victim, now);
}
function damage(room, victim, amount, killer, cause, now, opts) {
  if (!victim.alive || !victim.started) return 0;
  let broken = null;
  if (cause !== "zona") { // colete (corpo) / capacete (capa) seguram e gastam
    const ap = applyArmor(victim, amount, !!(opts && opts.head), now);
    amount = ap.dmg; broken = ap.broken;
  }
  if (amount > 0) clearEmote(room, victim, true); // apanhou: animacao cancela
  victim.hp -= amount;
  // indicador de dano: a vitima recebe de onde veio (origem) pra seta na tela.
  // Zona nao tem direcao (from null = borda toda acende).
  const from = opts && opts.from ? opts.from
    : (killer && cause !== "zona" ? [r2(killer.x), r2(killer.z)] : null);
  sseSend(victim, { type: "event", ev: {
    kind: "hurt", dmg: Math.round(amount), cause: cause || "tiro",
    head: !!(opts && opts.head), from: from, broken: broken,
    vest: victim.vest || 0, helm: victim.helm || 0,
    vd: Math.ceil(victim.vestDur || 0), hd: Math.ceil(victim.helmDur || 0),
    killerName: killer && killer.id !== victim.id ? killer.name : null
  }});
  if (victim.hp <= 0) killPlayer(room, victim, killer, cause, now, opts && opts.head);
  return amount;
}

/* ---------- relogio do servidor: snapshot 10x/s, zona, respawn, limpeza ---------- */
let lastZoneTick = 0;
setInterval(() => {
  const now = Date.now();
  const zoneTick = now - lastZoneTick >= 500;
  if (zoneTick) lastZoneTick = now;
  for (const [code, room] of rooms) {
    // timeout: jogador sumiu (trocou de app / perdeu conexao). No lobby a
    // carencia e bem maior; na partida, menor mas com reconexao.
    for (const p of [...room.players.values()]) {
      const limit = p.started ? PLAYER_TIMEOUT_MS : LOBBY_TIMEOUT_MS;
      if (now - p.lastSeen > limit) {
        if (room.ranked && room.ranked.state === "playing" && p.alive && !p.bot)
          killPlayer(room, p, null, "saiu", now); // caiu = colocacao definida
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
    zone: zoneAt(room, Date.now()),
    plane: publicPlane(room), serverNow: Date.now(), seed: room.seed,
    players: [...room.players.values()].map((p) => publicPlayer(p, Date.now())),
    ranked: publicRanked(room, Date.now())
  };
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
    sseSend(p, snapshot(room, now));
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 15000);
    req.on("close", () => {
      clearInterval(hb);
      if (p.sse === res) p.sse = null;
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
        if (!room || !room.ranked) return sendJson(res, 404, { ok: false, error: "sala_nao_encontrada" });
        if (room.ranked.state !== "queue")
          return sendJson(res, 409, { ok: false, error: "partida_comecou" });
        if ([...room.players.values()].filter((p) => !p.bot).length >= RANKED_TOTAL)
          return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      } else {
        for (const r of rooms.values()) {
          if (!r.ranked || r.ranked.state !== "queue") continue;
          const humans = [...r.players.values()].filter((p) => !p.bot).length;
          if (humans >= RANKED_TOTAL) continue;
          if (!room || humans > [...room.players.values()].filter((p) => !p.bot).length)
            room = r;
        }
        if (!room) {
          if (rooms.size >= MAX_ROOMS)
            return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
          const code = randCode();
          room = { code, createdAt: t, seed: crypto.randomInt(1e9),
                   players: new Map(), walls: new Map(), marks: new Map(),
                   plane: makePlaneRoute(), emptySince: 0,
                   ranked: { state:"queue",
                     matchId:"ranked-" + Date.now().toString(36) + "-" +
                       crypto.randomBytes(4).toString("hex"),
                     queueEndsAt: t + RANKED_QUEUE_MS, startedAt: 0,
                     real:0, bots:0, total:RANKED_TOTAL, alive:0 } };
          rooms.set(code, room);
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

    const room = rooms.get(cleanCode(body.code));
    const p = authPlayer(room, body);
    if (!room || !p) return sendJson(res, 404, { ok: false, error: "sala_ou_jogador_nao_encontrado" });
    p.lastSeen = t;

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
      return sendJson(res, 200, { ok: true, plane: publicPlane(room), serverNow: t });
    }

    if (url.pathname === "/api/state") {
      if (t - p.lastStateAt < 45) return sendJson(res, 200, { ok: true, throttled: true });
      p.lastStateAt = t;
      const s = body.s || {};
      p.drop = p.alive ? cleanDrop(s.ds) : 0;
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
      p.speed = clamp(s.sp, 0, 40);
      p.pose = p.alive ? cleanPose(s.ps) : 0;
      p.grounded = !!s.g;
      p.firing = !!s.f;
      // andou/atirar/agachou/deitou/pulou/caiu do aviao: animacao cancela
      if (p.emote && (p.speed > 1.2 || p.firing || p.pose !== 0 || p.drop || !p.grounded))
        clearEmote(room, p, true);
      p.started = true;
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/leave") {
      if (room.ranked && room.ranked.state === "playing" && p.alive && !p.bot)
        killPlayer(room, p, null, "saiu", t); // sair vivo = colocacao definida
      if (p.sse) { try { p.sse.end(); } catch (e) {} }
      room.players.delete(p.id);
      if (room.marks) room.marks.delete(p.id);
      broadcastEvent(room, { kind: "leave", id: p.id, name: p.name });
      // sala vazia fica viva por EMPTY_ROOM_TTL_MS (amigo ainda pode entrar
      // com o codigo / dono pode reconectar); a limpeza expira depois
      if (room.players.size === 0 && !room.emptySince) room.emptySince = t;
      return sendJson(res, 200, { ok: true });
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
          killed: !target.alive,
          targetHp: Math.max(0, Math.ceil(target.hp)) });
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
          head: !!ev.head, killed: !target.alive,
          targetHp: Math.max(0, Math.ceil(target.hp)) });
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
