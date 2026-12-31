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

/* PAINEL ADMINISTRATIVO (v22:20): conta banida nao entra em
   fila/sala online. Devolve o ban ou null (sem conta = guest,
   ban e por conta). */
async function banBlock(body) {
  if (!body || !body.sessionToken) return null;
  return shop.banForSession(body.sessionToken);
}
/* ANTI-HACK do servidor: sinais das validacoes que ja existem
   (tiro sem linha de visao, dano acima do teto da arma, tiro
   fora do alcance, cadencia impossivel, salto de posicao).
   Passou do limite na partida = ALERTA pro admin revisar no
   painel, com a evidencia. NUNCA bane sozinho. */
function ahSignal(room, p, kind, evidence) {
  if (!p || p.bot || !p.sessionToken) return;
  if (!p._ah) p._ah = {};
  const c = p._ah[kind] = (p._ah[kind] || 0) + 1;
  const limits = { wallhack:8, "dano-impossivel":3,
    "alcance-impossivel":5, cadencia:30, velocidade:3 };
  if (c !== (limits[kind] || 5)) return; // 1 alerta por tipo/partida
  const matchId = room.cs && room.cs.matchId ? room.cs.matchId
    : room.ranked && room.ranked.matchId ? room.ranked.matchId
    : "sala-" + room.code + "-" + room.createdAt;
  shop.reportAntihack(p.sessionToken, { kind,
    severity: kind === "wallhack" || kind === "dano-impossivel"
      ? "alta" : "media",
    evidence: evidence + " (" + c + "x na mesma partida)",
    matchId }).catch(() => {});
}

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
/* CONTRA SQUAD 4x4: azul x vermelho, ate 7 rodadas (primeiro a 4),
   loja antes de cada rodada, arena propria com barreira no meio
   durante compra/contagem. Tempos por env so pra teste automatizado. */
const CS_TOTAL = 8;
const CS_QUEUE_MS = parseInt(process.env.CS_QUEUE_MS || "10000", 10);
const CS_BUY_MS = parseInt(process.env.CS_BUY_MS || "12000", 10);
const CS_COUNT_MS = parseInt(process.env.CS_COUNT_MS || "3000", 10);
const CS_FIGHT_MS = parseInt(process.env.CS_FIGHT_MS || "100000", 10);
const CS_ROUND_END_MS = parseInt(process.env.CS_ROUND_END_MS || "4000", 10);
const CS_RECONNECT_MS = parseInt(process.env.CS_RECONNECT_MS || "60000", 10);
const CS_START_COINS = 500, CS_KILL_COINS = 200;
const CS_WIN_COINS = 500, CS_LOSS_COINS = 150, CS_DRAW_COINS = 250;
const CS_BOUNDS = { x: 38, z: 26 };
const CS_ITEMS = {
  ump:{ price:400, weapon:"ump", ammo:{ smg:64 } },
  escopeta:{ price:500, weapon:"escopeta", ammo:{ sg:18 } },
  mp40:{ price:600, weapon:"mp40", ammo:{ smg:64 } },
  rifle:{ price:700, weapon:"rifle", ammo:{ ar:60 } },
  scar:{ price:900, weapon:"scar", ammo:{ ar:60 } },
  awm:{ price:1500, weapon:"awm", ammo:{ sr:10 } },
  municao:{ price:100, ammo:{ ar:60, smg:64, sg:18, sr:10, hg:36 } },
  gelo:{ price:150 }, granada:{ price:150 }, kit:{ price:200 },
  colete:{ price:400 }, capacete:{ price:300 }
};
/* Arenas espelhadas em x (lados equilibrados): [x,z,meiaLarg,meiaProf,altura]
   com x>=0; o outro lado e o espelho. MESMA tabela no cliente. */
const CS_ARENA_HALF = [
  [[0,0,3,1.2,1.6],[0,-14,1.2,4,2.2],[0,14,1.2,4,2.2],
   [10,-8,4,1,1.2],[10,8,4,1,1.2],[18,0,1.2,5,2.4],
   [24,-14,3,3,1.1],[24,14,3,3,1.1],[14,-19,5,1,1.4],[14,19,5,1,1.4]],
  [[0,-8,5,1.2,2.4],[0,8,5,1.2,2.4],[12,0,1.2,6,2.4],
   [20,-12,4,1,1.2],[20,12,4,1,1.2],[26,0,3,3,1.1],
   [8,-18,3,3,1.4],[8,18,3,3,1.4],[28,-19,4,1,1.4],[28,19,4,1,1.4]],
  [[0,0,1.2,7,2.2],[10,-14,6,1,1.4],[10,14,6,1,1.4],
   [18,0,4,4,1.1],[26,-10,1.2,5,2.2],[26,10,1.2,5,2.2],
   [14,-20,3,1,1.1],[14,20,3,1,1.1],[30,0,1,4,1.6]]
];
function csArenaBlockers(arena) {
  const half = CS_ARENA_HALF[arena % CS_ARENA_HALF.length] || CS_ARENA_HALF[0];
  const out = [];
  for (const o of half) {
    out.push({ x:o[0], z:o[1], hw:o[2], hd:o[3], h:o[4], y0:0 });
    if (o[0] !== 0) out.push({ x:-o[0], z:o[1], hw:o[2], hd:o[3], h:o[4], y0:0 });
  }
  out.push({ x:-CS_BOUNDS.x - 0.6, z:0, hw:0.6, hd:CS_BOUNDS.z + 1, h:3.2, y0:0 });
  out.push({ x:CS_BOUNDS.x + 0.6, z:0, hw:0.6, hd:CS_BOUNDS.z + 1, h:3.2, y0:0 });
  out.push({ x:0, z:-CS_BOUNDS.z - 0.6, hw:CS_BOUNDS.x + 1, hd:0.6, h:3.2, y0:0 });
  out.push({ x:0, z:CS_BOUNDS.z + 0.6, hw:CS_BOUNDS.x + 1, hd:0.6, h:3.2, y0:0 });
  return out;
}
function csSpawn(team, idx) {
  const zs = [-9, -3, 3, 9];
  return [team === "blue" ? -32 : 32, zs[idx % 4]];
}
function csDefaultEquip() {
  return { bar:[null, null], reserve:{ ar:0, hg:36, sg:0, smg:0, sr:0 },
           kits:0, grenades:0, ice:1, vest:0, helm:0 };
}
function csSyncInv(p) {
  const e = p.csEquip || csDefaultEquip();
  p.inv = cleanInv({ kits:e.kits, grenades:e.grenades, ice:e.ice,
    ammo:Math.max(e.reserve.ar, e.reserve.smg, e.reserve.sg,
                  e.reserve.sr, e.reserve.hg),
    ammoType:"ar", weapons:e.bar.slice(), hasBat:false });
  p.aiBar = e.bar.slice();
  p.aiKits = e.kits; p.aiGrenades = e.grenades; p.aiIce = e.ice;
}
function csEquipPublic(p) {
  const e = p.csEquip || csDefaultEquip();
  return { bar:e.bar.slice(), reserve:Object.assign({}, e.reserve),
           kits:e.kits, grenades:e.grenades, ice:e.ice,
           vest:e.vest, helm:e.helm };
}
const MAX_ROOMS = 300;
/* Carencias: quem cria a sala troca pro WhatsApp pra mandar o codigo e o
   navegador do celular suspende a pagina. No lobby/espera o jogador so cai
   depois de 5 min sem sinal; na partida, 90 s (com reconexao pelo token).
   Sala vazia fica viva 15 min esperando o amigo digitar o codigo. */
const PLAYER_TIMEOUT_MS = parseInt(process.env.PLAYER_TIMEOUT_MS || "90000", 10);
const LOBBY_TIMEOUT_MS = parseInt(process.env.LOBBY_TIMEOUT_MS || "300000", 10);
const EMPTY_ROOM_TTL_MS = parseInt(process.env.EMPTY_ROOM_TTL_MS || "900000", 10);
const MAP_HALF = 264;   // mapa gigante 528x528 (igual ao cliente)
/* ===== MAPAS REVEZANDO igual Free Fire (desenho proprio) =====
   3 mapas: Ilha Verde, Cidade Alta e Porto Fazenda. Cada sala/
   partida sorteia um mapa DIFERENTE do anterior (revezando, nunca
   repete seguido) e todo mundo da sala joga no mesmo mapa.
   Geometria identica a do cliente (MAP_DEFS igual nos dois). */
const MAP_DEFS = {"ilha": {"id": "ilha", "name": "Ilha Verde", "desc": "vilas, mato e casas abertas", "center": [[-24, 54, 0], [-28, -30, 0], [30, -28, 0], [-56, -56, 1], [56, -58, 3], [-98, -30, 1], [98, -32, 3], [-32, -98, 0], [34, -100, 0], [100, -100, 3], [30, 32, 2], [-56, 58, 2], [58, 56, 2], [-98, 32, 1], [98, 34, 3], [-34, 100, 2], [36, 102, 2], [-100, 100, 1], [100, 100, 3]], "villages": [[-196, -196, "Vila Noroeste"], [196, -196, "Vila Nordeste"], [-196, 196, "Vila Sudoeste"], [196, 196, "Vila Sudeste"], [36, -200, "Vila Norte"], [36, 200, "Vila Sul"], [-200, 36, "Vila Oeste"], [200, 36, "Vila Leste"]], "walls": [[-16, -16, 12, 1.2], [18, -16, 1.2, 12], [-18, 18, 1.2, 12], [16, 20, 12, 1.2], [-44, -16, 12, 1.2], [44, 16, 12, 1.2], [-16, 42, 1.2, 12], [18, 44, 12, 1.2], [0, -44, 14, 1.2], [0, 44, 14, 1.2], [-44, 84, 12, 1.2], [46, -84, 12, 1.2], [-84, -44, 1.2, 12], [84, 44, 1.2, 12], [-84, 84, 12, 1.2], [84, -84, 12, 1.2], [-44, -84, 12, 1.2], [44, 86, 12, 1.2]], "structs": [["torre", -48, 14, 0, "Torre"], ["galpao", 44, -44, 0, "Galpão"], ["mercado", -16, -60, 0, "Mercadinho"], ["containers", 86, 64, 0, "Containers"], ["containers", -86, -86, 1, "Containers"], ["caixa", 14, 60, 0, "Caixa d'água"], ["predio", -12, 88, 0, "Prédio"], ["ponte", 0, -24, 0, "Ponte"]], "barricades": [[24, 8, 1], [-24, -8, 1], [8, -52, 0], [160, 24, 0], [-160, -24, 0], [24, 160, 1], [-24, -160, 1], [196, -120, 1], [-196, 120, 1], [120, 196, 0], [-120, -196, 0]], "fences": [[-60, -14, 1], [60, 86, 0], [-86, 60, 1], [160, -96, 1], [-160, 96, 1], [96, 160, 0], [-96, -160, 0], [232, 96, 0], [-232, -96, 0]], "rocks": [[60, -14, 2.5], [-60, 86, 2.8], [88, -64, 2.3], [168, 96, 2.6], [-168, -96, 2.6], [96, -168, 2.4], [-96, 168, 2.4], [232, -160, 2.8], [-232, 160, 2.8], [160, 232, 2.5], [-160, -232, 2.5]], "scatter": [46, 72, 18], "seeds": [424242, 777001, 31337], "extraRoads": [], "railZ": null, "spawns": [[-24, 65], [-188, -188], [204, -188], [-188, 204], [204, 204], [44, -192], [44, 208], [-192, 44], [208, 44], [120, 120], [-120, 120], [120, -120], [-120, -120], [0, 220], [220, 0], [0, -220], [-220, 0], [160, 60], [-160, -60], [60, -160], [-60, 160]]}, "cidade": {"id": "cidade", "name": "Cidade Alta", "desc": "prédios, avenidas e fábrica", "center": [[-24, 54, 0], [-28, -28, 0], [28, -28, 0], [-52, -28, 1], [52, -28, 3], [-28, -56, 0], [28, -56, 0], [-104, -52, 1], [104, -52, 3], [-52, -104, 0], [52, -104, 0], [-104, -104, 1], [104, -104, 3], [28, 28, 2], [-56, 84, 2], [56, 84, 2], [-104, 52, 1], [104, 52, 3], [-28, 112, 2]], "villages": [[-188, -188, "Beco Alto"], [188, -188, "Fábrica"], [-188, 188, "Estação"], [188, 188, "Mirante"], [36, -204, "Praça Norte"], [36, 204, "Mercado Velho"], [-204, 36, "Centro Velho"], [204, 36, "Torre Alta"]], "walls": [[-16, -16, 12, 1.2], [16, -16, 1.2, 12], [-16, 16, 1.2, 12], [16, 18, 12, 1.2], [0, -72, 16, 1.2], [0, 72, 16, 1.2], [-72, 0, 1.2, 16], [72, 0, 1.2, 16], [84, 84, 14, 1.2], [84, -120, 1.2, 14], [120, -84, 14, 1.2], [0, -144, 16, 1.2], [0, 144, 16, 1.2], [-144, 0, 1.2, 16], [144, 0, 1.2, 16]], "structs": [["torre", 84, 112, 0, "Mirante"], ["galpao", 84, -84, 0, "Fábrica"], ["mercado", 0, -84, 0, "Mercado"], ["containers", 120, 120, 0, "Depósito"], ["containers", -120, -120, 1, "Depósito"], ["caixa", -84, 112, 0, "Caixa d'água"], ["predio", -78, -78, 0, "Prédio Azul"], ["predio", 78, 28, 0, "Prédio Verde"], ["ponte", 0, -24, 0, "Passarela"], ["predioAlto", -84, -28, 0, "Hotel Central"], ["predioAlto", 84, -140, 0, "Escritórios"], ["predioAlto", -120, 84, 0, "Residencial"], ["predioAlto", 120, -28, 0, "Banco Velho"], ["containers", 160, -84, 1, "Carga"], ["containers", -160, 120, 0, "Carga"]], "barricades": [[24, 8, 1], [-24, -8, 1], [8, 52, 0], [-52, 52, 1], [52, -52, 0], [160, 24, 0], [-160, -24, 0], [24, 160, 1], [-24, -160, 1], [188, -120, 1], [-188, 120, 1], [120, 188, 0], [-120, -188, 0]], "fences": [[64, 112, 0], [-86, 60, 1], [160, -96, 1], [-160, 96, 1], [96, 160, 0], [-96, -160, 0]], "rocks": [[60, -14, 2.2], [-68, 64, 2.4], [168, 96, 2.4], [-168, -96, 2.4], [96, -168, 2.2], [-96, 168, 2.2]], "scatter": [62, 34, 8], "seeds": [515001, 515002, 515003], "extraRoads": [36, 108, 180], "railZ": null, "spawns": [[-24, 65], [-180, -180], [196, -180], [-180, 196], [196, 196], [44, -196], [44, 212], [-196, 44], [212, 44], [120, 120], [-120, 120], [120, -120], [-120, -120], [0, 220], [220, 0], [0, -220], [-220, 0], [160, 60], [-160, -60], [60, -160], [-60, 160]]}, "porto": {"id": "porto", "name": "Porto Fazenda", "desc": "containers, galpões e plantação", "center": [[-24, 54, 0], [-34, -26, 0], [26, -38, 0], [-62, -62, 1], [52, -52, 3], [-102, -36, 1], [98, -24, 3], [-26, -102, 0], [42, -96, 0], [102, -102, 3], [38, 26, 2], [-52, 62, 2], [62, 52, 2], [-102, 26, 1], [102, 42, 3], [-42, 96, 2], [28, 108, 2], [-96, 102, 1], [96, 96, 3]], "villages": [[-192, -192, "Silo"], [192, -192, "Cais Norte"], [-192, 192, "Curral"], [192, 192, "Armazém"], [-36, -204, "Plantação"], [-36, 204, "Fazenda Boa Vista"], [-204, -36, "Vila do Porto"], [204, -36, "Galpão Sul"]], "walls": [[-16, -16, 12, 1.2], [18, -16, 1.2, 12], [-18, 18, 1.2, 12], [16, 20, 12, 1.2], [0, -44, 14, 1.2], [0, 44, 14, 1.2], [-84, -44, 1.2, 12], [84, 44, 1.2, 12], [-44, 84, 12, 1.2], [46, -84, 12, 1.2], [160, 60, 12, 1.2], [-160, -60, 12, 1.2], [60, 160, 12, 1.2], [-60, -160, 12, 1.2]], "structs": [["torre", -56, -84, 0, "Mirante da Fazenda"], ["galpao", 150, -60, 0, "Armazém do Cais"], ["galpao", -84, 84, 0, "Galpão da Fazenda"], ["mercado", -16, -60, 0, "Feira"], ["containers", 196, 84, 0, "Containers"], ["containers", 196, -96, 1, "Containers"], ["containers", 160, 160, 0, "Containers"], ["containers", -86, -86, 1, "Containers"], ["caixa", 14, 60, 0, "Caixa d'água"], ["caixa", -120, 160, 0, "Caixa d'água"], ["predio", -12, 88, 0, "Casa Grande"], ["ponte", 0, -24, 0, "Ponte do Rio"], ["silo", 84, -84, 0, "Silo"], ["silo", -150, 60, 0, "Silo"]], "barricades": [[24, 8, 1], [-24, -8, 1], [8, -52, 0], [120, 24, 0], [-120, -24, 0], [24, 140, 1], [-24, -140, 1], [196, -140, 1], [-196, 140, 1], [140, 196, 0], [-140, -196, 0]], "fences": [[-60, -14, 1], [60, 86, 0], [-86, 60, 1], [120, -96, 1], [-120, 96, 1], [96, 140, 0], [-96, -140, 0], [232, 120, 0], [-232, -120, 0], [-160, 160, 1], [160, -160, 1], [36, 160, 0], [-64, -160, 0]], "rocks": [[60, -14, 2.5], [-60, 86, 2.8], [88, -64, 2.3], [168, 96, 2.6], [-168, -96, 2.6], [96, -168, 2.4], [-96, 168, 2.4], [160, 232, 2.5], [-160, -232, 2.5]], "scatter": [44, 92, 16], "seeds": [616001, 616002, 616003], "extraRoads": [], "railZ": -120, "spawns": [[-24, 65], [-184, -184], [200, -184], [-184, 200], [200, 200], [-28, -196], [-28, 212], [-196, -28], [212, -28], [120, 120], [-120, 120], [120, -120], [-120, -120], [0, 220], [220, 0], [0, -220], [-220, 0], [160, 60], [-160, -60], [60, -160], [-60, 160]]}};
const MAP_IDS = ["ilha", "cidade", "porto"];
let lastMapId = null;
function pickNextMap(exclude) {
  const pool = MAP_IDS.filter((id) => id !== exclude && id !== lastMapId);
  const id = pool[crypto.randomInt(pool.length)] || MAP_IDS[0];
  lastMapId = id;
  return id;
}
function mapDefOf(mapId) { return MAP_DEFS[mapId] || MAP_DEFS.ilha; }
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem letras/numeros confusos
const SPAWNS = [
  [-24, 65], [196, 196], [-196, 196], [196, -196], [-196, -196],
  [36, 200], [200, 36], [-200, 36], [120, 120], [-120, 120],
  [120, -120], [-120, -120], [0, 220], [220, 0], [0, -220],
  [-220, 0], [160, 60], [-160, -60], [60, -160], [-60, 160]
];
// skins de arma validas (so visual: cor do rastro da bala pros outros)
const GUN_SKIN_IDS = ["arma_dragao_fogo", "arma_caveira_neon",
  "arma_samurai_gelo", "arma_rei_galaxia"]; /* so as do Rifle Rapido */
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
const LONG_WEAPONS = ["rifle", "escopeta", "fuzil", "mp40", "ump",
  "awm", "scar", "uzi"];
function cleanInv(inv) {
  const n = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  inv = inv && typeof inv === "object" ? inv : {};
  /* 3 armas igual FF: ate 2 longas (sem repetir) + pistola sempre */
  const weapons = [];
  for (const w of (Array.isArray(inv.weapons) ? inv.weapons : [])) {
    if (LONG_WEAPONS.includes(w) && !weapons.includes(w) && weapons.length < 2)
      weapons.push(w);
  }
  while (weapons.length < 2) weapons.push(null);
  return { kits: n(inv.kits, 9), grenades: n(inv.grenades, 9),
    ice: n(inv.ice, 9), ammo: n(inv.ammo, 400),
    weapons, hasBat: !!inv.hasBat,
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
/* EP azul estilo FF: cogumelo enche (+60, teto 200); HP faltando =
   EP consome curando devagar (2 HP/s). Servidor manda hp+ep. */
const MAX_EP = 200, EP_PER_MUSHROOM = 60, EP_HEAL_PER_SEC = 2;
/* 6 personagens, 1 habilidade cada (v10:20). Servidor valida os efeitos
   que ele controla: velocidade, kit, gelo, EP. Atirador/Cacador sao
   mira/minimapa (cliente); bot atirador acerta mais aqui. */
const CHARACTERS = ["corredor", "medico", "gelador", "atirador", "cogumelo", "cacador"];
function cleanCharacter(v) {
  return CHARACTERS.includes(String(v || "")) ? String(v) : "corredor";
}
const ABILITY_CD = { corredor:30000, medico:30000, gelador:30000, atirador:30000, cogumelo:30000, cacador:30000 };
const ABILITY_DUR_MS = 15000; // habilidade ATIVA 15s pra todas; recarga 30s
function charOf(p) {
  return cleanCharacter(p && (p.character ||
    (p.cosmetics && p.cosmetics.character)));
}
function applyCharacter(p, cos, bodyChar) {
  p.character = cleanCharacter(cos && cos.character ? cos.character : bodyChar);
  if (!p.cosmetics) p.cosmetics = {};
  p.cosmetics.character = p.character;
  return p.character;
}
function epGain(p) { return charOf(p) === "cogumelo" ? 90 : EP_PER_MUSHROOM; }
function epHealRate(p) {
  const base = charOf(p) === "cogumelo" ? 3.5 : EP_HEAL_PER_SEC;
  // Cogumelo com habilidade ativa (15s): EP cura o dobro mais rapido
  return charOf(p) === "cogumelo" && (p.abilityUntil || 0) > Date.now() ? 7 : base;
}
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

/* ---------- painel do dono FORA do jogo (/painel) ----------
   Pagina separada servida pelo mesmo servidor: login com a mesma
   senha do dono e tudo cai no mesmo banco que o jogo le. Se o
   arquivo nao subir junto, o jogo continua abrindo normal. */
const painelPath = path.join(__dirname, "painel.html");
let painelHtml = null, painelGz = null, painelEtag = "";
try {
  painelHtml = fs.readFileSync(painelPath);
  painelGz = zlib.gzipSync(painelHtml, { level: 9 });
  painelEtag = '"' + crypto.createHash("sha1").update(painelHtml).digest("hex").slice(0, 16) + '"';
} catch (e) { painelHtml = null; }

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
  room.mapId = pickNextMap(room.mapId || null); // revezando: nao repete o mapa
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
  const spawns = mapDefOf(room.mapId).spawns || SPAWNS;
  const slot = room.players.size % spawns.length;
  const spawn = spawns[slot];
  return {
    id: crypto.randomBytes(6).toString("hex"),
    token: crypto.randomBytes(12).toString("hex"),
    name: cleanName(name), color: cleanColor(color), slot,
    x: spawn[0], y: 0, z: spawn[1], ry: Math.PI,
    hp: MAX_HP, ep: 0, alive: true, started: false,
    weapon: "pistola", speed: 0, grounded: true, firing: false, pose: 0, drop: 0,
    vest: 0, helm: 0, vestDur: 0, helmDur: 0, backpack: 0, armorResetUntil: 0, inv: cleanInv(null),
    character: "corredor",
    cosmetics: { skin: null, pants: null, gun: null, guns: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null, counterSquad: null, character: "corredor" },
    scope: 0,
    kills: 0, deaths: 0, respawnAt: 0, spawnCount: 0,
    bot: false, sessionToken: null, capas: 0, place: 0, rankedAwarded: false,
    likes: 0, likedTargets: {}, lastLikeAt: 0, dmgDealt: 0,
    quit: false, disconnectedAt: 0,
    teamId: null, teamPlace: 0, downed: false, bleedHp: 0, downedUntil: 0,
    csTeam: null, csCoins: null, csKills: 0, csDeaths: 0, csDmg: 0,
    csCapas: 0, csReady: false, csAwarded: false, csEquip: null,
    csEquipVersion: 0, csDiedRound: false, csDiedPrev: false,
    reviveBy: null, reviveUntil: 0, reviveStartAt: 0, reviveDur: 0, downedBy: null,
    emote: null, emoteUntil: 0, lastEmoteAt: 0,
    lastSeen: Date.now(), lastStateAt: 0, lastShotAt: 0, lastBoomAt: 0, lastHealAt: 0, lastIceAt: 0, lastMushroomAt: 0,
    lastMeleeAt: 0, lastMarkAt: 0,
    hitWindow: [], sse: null
  };
}
/* RANQUEADA OTIMIZADA: snapshot 10x/s nao manda o cosmetics inteiro
   (historico de patente, conta etc.) de cada jogador — so o que a
   tela usa pra desenhar o boneco/placa. Cache por jogador: so
   remonta quando o objeto troca ou likes/personagem mudam. */
function publicCosmetics(p) {
  const cos = p.cosmetics || {};
  if (p._cosPub && p._cosSrc === cos &&
      p._cosLikes === (cos.likes || 0) &&
      p._cosChar === (cos.character || "")) return p._cosPub;
  const rk = cos.ranked;
  const pub = {
    skin: cos.skin || null, pants: cos.pants || null, gun: cos.gun || null,
    guns: cos.guns || {}, title: cos.title || null,
    level: cos.level || 1, influencer: !!cos.influencer,
    nameColor: cos.nameColor || null,
    character: cos.character || "corredor",
    likes: cos.likes || 0,
    ranked: rk ? { label: rk.label, key: rk.key, div: rk.div,
                   points: rk.points } : null,
    counterSquad: cos.counterSquad ? {
      label: cos.counterSquad.label, key: cos.counterSquad.key,
      div: cos.counterSquad.div, points: cos.counterSquad.points } : null
  };
  if (cos.gunDefs && Object.keys(cos.gunDefs).length)
    pub.gunDefs = cos.gunDefs;
  p._cosSrc = cos; p._cosLikes = cos.likes || 0;
  p._cosChar = cos.character || ""; p._cosPub = pub;
  return pub;
}
function publicPlayer(p, now) {
  const emoteLeft = p.emote && p.emoteUntil > (now || Date.now())
    ? p.emoteUntil - (now || Date.now()) : 0;
  return {
    id: p.id, name: p.name, color: p.color,
    x: r2(p.x), y: r2(p.y), z: r2(p.z), ry: r2(p.ry),
    hp: Math.max(0, Math.ceil(p.hp)), ep: Math.max(0, Math.ceil(p.ep || 0)),
    alive: p.alive, started: p.started,
    weapon: p.weapon, speed: r2(p.speed), grounded: p.grounded, firing: p.firing,
    pose: p.pose || 0, ds: p.drop || 0, vest: p.vest || 0, helm: p.helm || 0,
    vd: Math.ceil(p.vestDur || 0), hd: Math.ceil(p.helmDur || 0),
    bp: p.backpack || 0,
    em: emoteLeft > 0 ? { id: p.emote, left: emoteLeft } : null,
    kills: p.kills, deaths: p.deaths, bot: !!p.bot, place: p.place || 0,
    team: p.teamId || null, downed: !!p.downed, character: charOf(p),
    bleed: p.downed ? Math.max(0, Math.ceil(p.bleedHp || 0)) : 0,
    downLeft: p.downed ? Math.max(0, (p.downedUntil || 0) - (now || Date.now())) : 0,
    reviving: !!(p.reviveBy && p.reviveUntil > (now || Date.now())),
    reviveById: p.reviveBy || null,
    reviveLeft: p.reviveBy ? Math.max(0, (p.reviveUntil || 0) - (now || Date.now())) : 0,
    reviveDur: p.reviveBy ? (p.reviveDur || 4000) : 0,
    level: Math.max(1, Math.min(100, Math.floor(Number(p.cosmetics && p.cosmetics.level) || 1))),
    cosmetics: publicCosmetics(p),
    sc: p.scope || 0,
    accountId: p.cosmetics && p.cosmetics.accountId ? p.cosmetics.accountId : null,
    likes: Math.max(0, Math.floor(Number(
      (p.cosmetics && p.cosmetics.likes != null ? p.cosmetics.likes : p.likes)) || 0)),
    cs: p.csTeam ? { team:p.csTeam, coins:p.csCoins || 0,
      kills:p.csKills || 0, deaths:p.csDeaths || 0,
      ready:!!p.csReady, equipVersion:p.csEquipVersion || 0,
      equip:csEquipPublic(p) } : null
  };
}
function snapshot(room, now) {
  const isCs = !!room.cs;
  return {
    type: "snap", t: now, code: room.code,
    zone: isCs ? null : zoneAt(room, now),
    plane: isCs ? null : publicPlane(room),
    players: [...room.players.values()].map((p) => publicPlayer(p, now)),
    walls: [...(room.walls || new Map()).values()].map((w) => publicWall(w, now)),
    loot: isCs ? [] : [...(room.lootBoxes || new Map()).values()].map((b) => publicLootBox(b, now)),
    seed: room.seed, map: room.mapId || "ilha",
    air: isCs ? null : publicAir(room, now),
    ranked: isCs ? null : publicRanked(room, now),
    cs: isCs ? publicCs(room, now) : null,
    marks: isCs ? [] : [...(room.marks || new Map()).values()]
  };
}
function sseSend(p, obj) {
  if (!p.sse) return;
  try { p.sse.write("data: " + JSON.stringify(obj) + "\n\n"); } catch (e) { /* conexao caiu */ }
}
function broadcast(room, obj, exceptId) {
  /* serializa 1 vez e manda a mesma linha pra todo mundo (sala cheia
     era 14 JSON.stringify do mesmo snapshot a cada tick) */
  const line = "data: " + JSON.stringify(obj) + "\n\n";
  for (const p of room.players.values()) {
    if (p.id === exceptId || !p.sse) continue;
    try { p.sse.write(line); } catch (e) { /* conexao caiu */ }
  }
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
  const inv = victim.inv || cleanInv(null);
  /* caixa do morto leva as 3 armas: 2 longas + pistola (+ bastao) */
  for (const w of (inv.weapons || []))
    if (w) add({ type: "weapon", weapon: w });
  add({ type: "weapon", weapon: "pistola" });
  if (inv.hasBat) add({ type: "bat" });
  if (inv.ammo > 0) add({ type: "ammo", weapon: inv.ammoType, amount: Math.min(inv.ammo, 120) });
  for (let i = 0; i < inv.kits; i++) add({ type: "kit" });
  for (let i = 0; i < inv.grenades; i++) add({ type: "grenade" });
  for (let i = 0; i < inv.ice; i++) add({ type: "ice" });
  if (victim.vest > 0) add({ type: "vest", level: victim.vest, dur: Math.ceil(victim.vestDur || 0) });
  if (victim.helm > 0) add({ type: "helm", level: victim.helm, dur: Math.ceil(victim.helmDur || 0) });
  if (victim.backpack > 0) add({ type: "backpack", level: victim.backpack });
  // cogumelo nunca vai pra caixa: so no mato do mapa (estilo FF)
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
   ONDA DE 3 DROPS ESPALHADOS pelo mapa (pedido do Vice): primeiro
   ~45s de partida, depois a cada ~75s (max 6 ondas).
   Aviao cruza o mapa, solta a caixa no meio da rota, ela desce de
   paraquedas e vira caixa de loot forte (mesmo sistema da caixa do
   morto: quem pegar primeiro leva, some pra todos). */
const AIR_FIRST_MS = Number(process.env.AIR_FIRST_MS) || 45000;
const AIR_EVERY_MS = Number(process.env.AIR_EVERY_MS) || 75000;
const AIR_MAX = 6; /* ondas */
const AIR_PER_WAVE = 3; /* drops por onda, espalhados */
const AIR_Y = 78;
const AIR_SPEED = Number(process.env.AIR_SPEED) || 58;
const AIR_FALL_MS = Number(process.env.AIR_FALL_MS) || 10400;
/* Casas/estruturas/bloqueadores POR MAPA (cache: monta 1x por mapa).
   Espelho exato do cliente: parede com vao de porta, telhado, muro,
   caixa, arvore e estrutura bloqueiam tiro/granada/bot de verdade. */
const STRUCT_SIZES = { torre:[7,7], galpao:[13,10], mercado:[11,9],
  containers:[11,9], caixa:[6,6], predio:[13,11], ponte:[28,4],
  predioAlto:[13,13], silo:[8,8] };
function housesFor(def) {
  const spots = def.center.map((c) => [c[0], c[1], c[2] * Math.PI / 2]);
  def.villages.forEach((v, vi) => {
    [[-24,-19,0],[24,-19,Math.PI/2],[-24,21,Math.PI],[24,21,-Math.PI/2],
     [0,-38,0],[0,40,Math.PI]].forEach((o) => {
      const ox = vi >= 6 ? o[1] : o[0], oz = vi >= 6 ? o[0] : o[1];
      spots.push([v[0] + ox, v[1] + oz, o[2] + (vi % 2 ? Math.PI : 0)]);
    });
  });
  return spots.map((h, idx) => {
    const house = { idx, x: h[0], z: h[1], rot: h[2],
      doorX: h[0] + Math.sin(h[2]) * 7.1, doorZ: h[1] + Math.cos(h[2]) * 7.1 };
    /* v09:55 comodo interno: vao da divisoria (espelho do cliente) */
    const rd = houseLocalPoint(house, 1.7, 1.8);
    house.roomDoorX = rd[0]; house.roomDoorZ = rd[1];
    return house;
  });
}
function structInfoFor(def) {
  const out = def.structs.map((st) => {
    const sz = STRUCT_SIZES[st[0]] || [8, 8];
    return [st[1], st[2], sz[0], sz[1]];
  });
  def.barricades.forEach((b) => out.push([b[0], b[1], b[2] ? 7 : 2, b[2] ? 2 : 7]));
  def.fences.forEach((f) => out.push([f[0], f[1], f[2] ? 12 : 2, f[2] ? 2 : 12]));
  def.rocks.forEach((r) => out.push([r[0], r[1], 5, 5]));
  def.villages.forEach((v) => out.push([v[0], v[1], 9, 9]));
  return out;
}
function houseLocalPoint(h, lx, lz) {
  const c = Math.cos(h.rot), sn = Math.sin(h.rot);
  return [h.x + lx * c + lz * sn, h.z - lx * sn + lz * c];
}
function houseLocalOf(h, x, z) {
  const dx = x - h.x, dz = z - h.z;
  const c = Math.cos(h.rot), sn = Math.sin(h.rot);
  return [dx * c - dz * sn, dx * sn + dz * c];
}
const MAP_GEO_CACHE = {};
function mapGeo(mapId) {
  const def = mapDefOf(mapId);
  if (MAP_GEO_CACHE[def.id]) return MAP_GEO_CACHE[def.id];
  const houses = housesFor(def);
  const structInfo = structInfoFor(def);
  const B = [];
  const obs = (x,z,hw,hd,h,y0) => B.push({x,z,hw,hd,h,y0:y0||0});
  for (const house of houses) {
    const sideways = Math.abs(Math.sin(house.rot)) > 0.5;
    const wall = (lx,lz,lw,ld,h,y0) => {
      const wp = houseLocalPoint(house,lx,lz);
      obs(wp[0],wp[1],(sideways?ld:lw)/2,(sideways?lw:ld)/2,h||4.2,y0||0);
    };
    wall(0,-4.3,10,0.4); wall(-4.8,0,0.4,8.2); wall(4.8,0,0.4,8.2);
    wall(-2.975,4.3,4.05,0.4); wall(2.975,4.3,4.05,0.4);
    wall(0,4.3,1.9,0.4,4.2,2.75); /* verga sobre a porta */
    /* v09:55 divisoria do comodo (vao z 1.0..2.6) + sofa + prateleira */
    wall(1.7,-1.65,0.32,5.3); wall(1.7,3.45,0.32,1.7);
    wall(1.7,1.8,0.32,1.6,4.2,2.6); /* verga do vao interno */
    wall(-3.1,3.45,2.7,1.15,1.15);
    wall(4.35,-1.9,0.6,2.6,2.1);
    /* v17:12 telhado por estilo: cidade laje plana baixa, ilha/porto
       duas aguas em 3 faixas (tiro por cima da laje passa, tiro na
       agua/cumeeira bloqueia) + folha da porta aberta + pilares */
    const style = def.id;
    if (style === "cidade") {
      obs(house.x,house.z,sideways?4.85:5.35,sideways?5.35:4.85,4.65,4.15);
    } else {
      const roofH = style === "porto" ? 3.4 : 2.6;
      for (const lz of [-3.5,0,3.5]) {
        const c = houseLocalPoint(house,0,lz);
        const top = 4.3 + roofH * (1 - Math.max(0,Math.abs(lz)-1.75)/5.25);
        obs(c[0],c[1],sideways?1.75:5.65,sideways?5.65:1.75,top,4.15);
      }
      const pilX = style === "ilha" ? 2.3 : 2.2;
      const pilZ = 4.5 + (style === "ilha" ? 1.25 : 1.15);
      for (const px of [-pilX,pilX]) {
        const pp = houseLocalPoint(house,px,pilZ);
        obs(pp[0],pp[1],0.16,0.16,3.0);
      }
    }
    wall(-1.7,3.8,1.6,1.1,2.75); /* folha da porta (wall ja gira) */
    if (house.idx % 3 === 2) wall(-3.55,-3.1,1.4,1.4,2.35);
    else wall(0,-3.4,sideways?1.2:2.6,sideways?2.6:1.2,1.05);
  }
  def.walls.forEach(w=>obs(w[0],w[1],w[2]/2,w[3]/2,2.35));
  const stairs=(ox,oz,lx,lz,dx,dz,steps,rise,run,width)=>{
    for(let i=0;i<steps;i++){const top=rise*(i+1);
      obs(ox+lx+dx*(i*run+run/2),oz+lz+dz*(i*run+run/2),
          (dx?run:width)/2,(dz?run:width)/2,top);}
  };
  const structBlockers = {
    torre(x,z){
      [[-2.2,-2.2],[2.2,-2.2],[-2.2,2.2],[2.2,2.2]].forEach(p=>obs(x+p[0],z+p[1],.24,.24,5.2));
      obs(x,z,2.9,2.9,5.55,5.2);
      [[0,-2.82,5.8,.16],[-2.82,0,.16,5.8],[2.82,0,.16,5.8]].forEach(r=>obs(x+r[0],z+r[1],r[2]/2,r[3]/2,6.4,5.55));
      obs(x,z,3.4,3.4,9.15,7.45); stairs(x,z,6.6,3.6,-1,0,12,.45,.62,1.5);
    },
    galpao(x,z){
      [[-5.6,-4.1],[0,-4.1],[5.6,-4.1],[-5.6,4.1],[5.6,4.1]].forEach(p=>obs(x+p[0],z+p[1],.26,.26,4.2));
      obs(x,z-4.35,6.2,.2,3.4); obs(x-5.85,z,.2,4.3,2.2); obs(x,z,6.5,4.8,4.55,4.2);
      [[-3.6,-2.4,1.6],[-1.8,-2.6,1.3],[3.8,-2.2,1.7],[3.9,1.8,1.4],[-4,2,1.5]]
        .forEach(c=>obs(x+c[0],z+c[1],c[2]/2,c[2]/2,c[2]));
      obs(x-3.5,z-2.4,.6,.6,2.8,1.6);
    },
    mercado(x,z){
      obs(x,z-4,5,.22,3.6); obs(x-5,z,.22,4,3.6); obs(x+5,z,.22,4,3.6);
      obs(x-3.05,z+4,1.95,.22,3.6); obs(x+3.05,z+4,1.95,.22,3.6);
      obs(x,z+4,1.1,.22,3.6,2.7); obs(x,z,5.5,4.5,4.0,3.6);
      [[-3,-2.6],[0,-2.6],[3,-2.6],[-3.4,1.2]].forEach(p=>obs(x+p[0],z+p[1],1.1,.45,1.7));
    },
    containers(x,z,flip){
      const cont=(cx,cz,cy,alongX)=>{const w=alongX?6.2:2.5,d=alongX?2.5:6.2;
        obs(x+cx,z+cz,w/2,d/2,cy+2.6,cy);};
      cont(0,0,0,!flip); cont(flip?.4:-.4,.3,2.6,!flip);
      cont(flip?-3.6:3.8,flip?1.5:2.2,0,flip);
      obs(x+(flip?3.4:-3.8),z+(flip?-2.4:2.6),.8,.8,1.55);
    },
    caixa(x,z){
      [[-1.9,-1.9],[1.9,-1.9],[-1.9,1.9],[1.9,1.9]].forEach(p=>obs(x+p[0],z+p[1],.24,.24,6));
      obs(x,z,2.45,2.45,9.15,6.05);
    },
    predio(x,z){
      obs(x,z-5,6,.22,3.6); obs(x-6,z,.22,5,3.6); obs(x+6,z,.22,5,3.6);
      obs(x-3.55,z+5,2.45,.22,3.6); obs(x+3.55,z+5,2.45,.22,3.6);
      obs(x,z+5,1.1,.22,3.6,2.7);
      obs(x-1.05,z,4.95,5.15,3.92,3.6); obs(x+4.95,z-4.3,1.05,.85,3.92,3.6);
      stairs(x,z,4.95,4.1,0,-1,8,.49,.95,1.9);
      [[0,-5.05,12.2,.18],[-6.05,0,.18,10.2],[0,5.05,12.2,.18],[6.05,-4.2,.18,1.8]]
        .forEach(r=>obs(x+r[0],z+r[1],r[2]/2,r[3]/2,4.88,3.92));
      obs(x-4.2,z-3.4,.8,.8,5.52,3.92);
    },
    ponte(x,z){
      obs(x,z,9,1.6,3.18,2.82); obs(x,z-1.52,9,.12,3.95,3.18); obs(x,z+1.52,9,.12,3.95,3.18);
      [[-7,-1.2],[7,-1.2],[-7,1.2],[7,1.2],[0,-1.2],[0,1.2]].forEach(p=>obs(x+p[0],z+p[1],.26,.26,3));
      stairs(x,z,-13.6,0,1,0,7,.45,.68,2.2); stairs(x,z,13.6,0,-1,0,7,.45,.68,2.2);
    },
    predioAlto(x,z){ /* torre da cidade: solida, loot na base */
      obs(x,z,6,6,16); obs(x,z,6.4,6.4,16.8,16);
      obs(x,z+7,4,1,3.2,2.8); /* marquise */
    },
    silo(x,z){ /* silo da fazenda/porto */
      obs(x,z,3.2,3.2,12); obs(x,z,3.6,3.6,15,12);
    }
  };
  for (const st of def.structs) {
    const fn = structBlockers[st[0]];
    if (fn) fn(st[1], st[2], !!st[3]);
  }
  const barricade=(x,z,alongX)=>obs(x,z,alongX?3.4:.55,alongX?.55:3.4,1.25);
  def.barricades.forEach(a=>barricade(a[0],a[1],a[2]));
  const fence=(x,z,alongX)=>obs(x,z,alongX?6.2:.16,alongX?.16:6.2,1.3);
  def.fences.forEach(a=>fence(a[0],a[1],a[2]));
  def.rocks.forEach(r=>obs(r[0],r[1],r[2]*.82,r[2]*.82,r[2]*1.15));
  for (const v of def.villages) {
    obs(v[0],v[1],1.9,1.9,1.15); obs(v[0]+3.1,v[1]+1.8,.7,.7,1.3);
    obs(v[0]-3.2,v[1]-1.6,.5,.5,1.0); obs(v[0],v[1],2.0,2.0,3.65,2.55);
  }
  /* scatter identico ao cliente (mesma seed/ordem): caixa/arvore/pedra */
  const placed=[];
  const spotFree=(x,z,minD)=>{
    for(const r of [0,72,144]) if(Math.abs(Math.abs(x)-r)<9||Math.abs(Math.abs(z)-r)<9)return false;
    for(const r of (def.extraRoads||[])) if(Math.abs(Math.abs(x)-r)<7||Math.abs(Math.abs(z)-r)<7)return false;
    if(def.railZ!=null && Math.abs(z-def.railZ)<7)return false;
    if(Math.hypot(x,z)<18||Math.hypot(x+24,z-65)<12)return false;
    for(const h of houses)if(Math.abs(x-h.x)<10&&Math.abs(z-h.z)<10)return false;
    for(const st of structInfo)
      if(Math.abs(x-st[0])<st[2]/2+4&&Math.abs(z-st[1])<st[3]/2+4)return false;
    for(const q of placed)if(Math.hypot(x-q[0],z-q[1])<minD)return false;
    return true;
  };
  const scatter=(count,minD,seed)=>{
    const R=seededRand(seed),out=[];let tries=0;
    while(out.length<count&&tries<count*60){tries++;
      const x=(R()*2-1)*(MAP_HALF-12),z=(R()*2-1)*(MAP_HALF-12);
      if(!spotFree(x,z,minD))continue;
      placed.push([x,z]);out.push([x,z]);}
    return out;
  };
  scatter(def.scatter[0],12,def.seeds[0]).forEach((c,i)=>obs(c[0],c[1],.775,.775,i%3===0?2.7:1.55));
  scatter(def.scatter[1],13,def.seeds[1]).forEach(c=>obs(c[0],c[1],.55,.55,2.7));
  scatter(def.scatter[2],16,def.seeds[2]).forEach(c=>obs(c[0],c[1],1.5,1.5,1.9));
  const geo = { def, houses, structInfo, blockers: B };
  MAP_GEO_CACHE[def.id] = geo;
  return geo;
}
function insideHouse(x, z, mapId) {
  for (const h of mapGeo(mapId).houses) {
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
/* ===== MAPA/BLOQUEADORES (espelho do cliente) =====
   Parede, telhado, muro, caixa, arvore, pedra e estrutura bloqueiam
   tiro/granada de verdade. Casa: paredes com vao de porta de verdade
   + verga + laje/telhado; so pela porta o tiro passa. */
/* segmento x caixa 3D: devolve t da entrada ou -1 */
function segBoxT(x1,y1,z1,x2,y2,z2,o) {
  const dx=x2-x1,dy=y2-y1,dz=z2-z1;
  let t0=0,t1=1;
  const axes=[[x1,dx,o.x-o.hw,o.x+o.hw],[y1,dy,o.y0||0,o.h],[z1,dz,o.z-o.hd,o.z+o.hd]];
  for (const a of axes) {
    if (Math.abs(a[1])<1e-9) { if(a[0]<a[2]||a[0]>a[3])return -1; }
    else {
      let ta=(a[2]-a[0])/a[1],tb=(a[3]-a[0])/a[1];
      if(ta>tb){const tmp=ta;ta=tb;tb=tmp;}
      t0=Math.max(t0,ta);t1=Math.min(t1,tb);
      if(t0>t1)return -1;
    }
  }
  return t0;
}
/* linha de visao do servidor: analitica, sem amostragem. Parede,
   telhado, muro, caixa, gelo bloqueiam; porta aberta deixa passar. */
function serverLOS(room,x1,z1,x2,z2,y1,y2,opts) {
  const ay=isFinite(y1)?y1:1.45, by=isFinite(y2)?y2:1.35;
  const dist=Math.hypot(x2-x1,y2-y1,z2-z1)||Math.hypot(x2-x1,z2-z1);
  const eps=Math.min(0.45,0.18/Math.max(0.001,dist));
  const minX=Math.min(x1,x2),maxX=Math.max(x1,x2);
  const minZ=Math.min(z1,z2),maxZ=Math.max(z1,z2);
  const blockers = room && room.cs ? csArenaBlockers(room.cs.arena)
                                   : mapGeo(room && room.mapId).blockers;
  for (const o of blockers) {
    if(o.x+o.hw<minX||o.x-o.hw>maxX||o.z+o.hd<minZ||o.z-o.hd>maxZ)continue;
    const t=segBoxT(x1,ay,z1,x2,by,z2,o);
    if(t>eps&&t<1-eps)return false;
  }
  const wallList=(opts&&opts.walls)||(room&&room.walls?room.walls.values():[]);
  for (const w of wallList) {
    if(opts&&opts.ignoreWallId&&w.id===opts.ignoreWallId)continue;
    if(Math.min(ay,by)>1.98)continue;
    if(segmentHitsWall(x1,z1,x2,z2,w)) {
      /* gelo colado no atirador/alvo nao bloqueia o proprio tiro */
      const d1=Math.hypot(w.x-x1,w.z-z1),d2=Math.hypot(w.x-x2,w.z-z2);
      if((opts&&opts.strictIce)||(d1>0.55&&d2>0.55))return false;
    }
  }
  return true;
}
function poseEyeY(p,base) {
  return (p&&isFinite(p.y)?p.y:0)+(p&&p.pose===2?0.55:p&&p.pose===1?1.05:(base||1.45));
}
function poseTargetY(p) {
  return (p&&isFinite(p.y)?p.y:0)+(p&&(p.downed||p.pose===2)?0.45:p&&p.pose===1?0.95:1.3);
}
/* ===== BOTS CAINDO ESPALHADOS NO MATO =====
   Campo aberto: longe de casa/vila/estrutura/rua e um do outro,
   alcancavel guiando a queda a partir da rota do aviao. */
function fieldSpotOk(x,z,route,avoid,relax,mapId) {
  const geo = mapGeo(mapId);
  if(Math.abs(x)>MAP_HALF-16||Math.abs(z)>MAP_HALF-16)return false;
  const houseD=relax?22:32, roadD=relax?9:13;
  for(const h of geo.houses)if(Math.hypot(x-h.x,z-h.z)<houseD)return false;
  for(const st of geo.structInfo)
    if(Math.hypot(x-st[0],z-st[1])<Math.max(st[2],st[3])/2+(relax?10:16))return false;
  const roads=[0,72,-72,144,-144];
  (geo.def.extraRoads||[]).forEach(r=>{roads.push(r,-r);});
  for(const r of roads)
    if(Math.abs(x-r)<roadD||Math.abs(z-r)<roadD)return false;
  if(geo.def.railZ!=null && Math.abs(z-geo.def.railZ)<roadD)return false;
  if(route){
    const d=planeDir(route);
    const proj=((x-route.x1)*d.x+(z-route.z1)*d.z)/d.len;
    const px=route.x1+d.x*d.len*proj,pz=route.z1+d.z*d.len*proj;
    if(proj<0.04||proj>0.96||Math.hypot(x-px,z-pz)>(relax?125:96))return false;
  }
  for(const a of (avoid||[]))
    if(Math.hypot(x-a[0],z-a[1])<(relax?26:40))return false;
  return true;
}
function pickFieldSpots(count,route,avoid,mapId) {
  if(count<=0)return [];
  let cand=[];
  for(let relax=0;relax<3&&cand.length<count*8;relax++){
    cand=[];
    for(let gx=-240;gx<=240;gx+=16)for(let gz=-240;gz<=240;gz+=16){
      const x=gx+(Math.random()*2-1)*6,z=gz+(Math.random()*2-1)*6;
      if(fieldSpotOk(x,z,route,avoid,relax,mapId))cand.push([x,z]);
    }
  }
  const out=[];
  while(out.length<count&&cand.length){
    let best=null,bestScore=-1;
    for(const c of cand){
      let minD=1e9;
      for(const o of out)minD=Math.min(minD,Math.hypot(c[0]-o[0],c[1]-o[1]));
      for(const a of (avoid||[]))minD=Math.min(minD,Math.hypot(c[0]-a[0],c[1]-a[1])*1.25);
      const score=out.length?minD:Math.random()*1000;
      if(score>bestScore){bestScore=score;best=c;}
    }
    out.push(best);
    cand=cand.filter(c=>Math.hypot(c[0]-best[0],c[1]-best[1])>18);
  }
  while(out.length<count){
    const a=Math.random()*Math.PI*2,rad=90+Math.random()*130;
    out.push([clamp(Math.sin(a)*rad,-MAP_HALF+18,MAP_HALF-18),
              clamp(Math.cos(a)*rad,-MAP_HALF+18,MAP_HALF-18)]);
  }
  return out;
}
/* ===== COLISAO DOS BOTS DO SERVIDOR (nao atravessa nada) =====
   Parede de casa (so pela porta), muro, caixa, container, cerca,
   barricada, arvore, pedra, estrutura e PAREDE DE GELO bloqueiam o
   bot de verdade, com deslize no eixo livre pra contornar. Antes so
   o perimetro da casa era checado: bot atravessava gelo/muro/caixa. */
function botBlockedAt(room, bot, tx, tz) {
  const R = 0.5;
  if (room && room.cs) {
    if (Math.abs(tx) > CS_BOUNDS.x - 0.4 || Math.abs(tz) > CS_BOUNDS.z - 0.4)
      return true;
    /* barreira do meio durante compra/contagem */
    if (room.cs.phase !== "fight") {
      if (bot.csTeam === "blue" && tx > -1.2) return true;
      if (bot.csTeam === "red" && tx < 1.2) return true;
    }
    for (const o of csArenaBlockers(room.cs.arena)) {
      if (o.h < 0.62) continue;
      if (Math.abs(tx - o.x) >= o.hw + R || Math.abs(tz - o.z) >= o.hd + R)
        continue;
      if (Math.abs(bot.x - o.x) < o.hw + R &&
          Math.abs(bot.z - o.z) < o.hd + R) continue;
      return true;
    }
    if (room.walls) for (const w of room.walls.values()) {
      if (Math.hypot(tx - w.x, tz - w.z) > 3.2) continue;
      if (segmentHitsWall(bot.x, bot.z, tx, tz, w)) return true;
    }
    return false;
  }
  const geo = mapGeo(room && room.mapId);
  for (const h of geo.houses) {
    if (Math.abs(tx - h.x) > 9 && Math.abs(bot.x - h.x) > 9) continue;
    if (Math.abs(tz - h.z) > 9 && Math.abs(bot.z - h.z) > 9) continue;
    const [ax, az] = houseLocalOf(h, bot.x, bot.z);
    const [bx, bz] = houseLocalOf(h, tx, tz);
    const aIn = Math.abs(ax) < 5 && Math.abs(az) < 4.5;
    const bIn = Math.abs(bx) < 5 && Math.abs(bz) < 4.5;
    if (aIn === bIn) continue;
    const door = houseLocalPoint(h, 0, 4.5);
    if (distPointSeg(door[0], door[1], bot.x, bot.z, tx, tz) < 1.15) continue;
    return true;
  }
  for (const o of geo.blockers) {
    if ((o.y0 || 0) > 0.45 || o.h < 0.62) continue; /* laje/telhado/degrau baixo */
    if (Math.abs(tx - o.x) >= o.hw + R || Math.abs(tz - o.z) >= o.hd + R)
      continue;
    /* ja estava dentro desse bloco: deixa sair, nao prende */
    if (Math.abs(bot.x - o.x) < o.hw + R && Math.abs(bot.z - o.z) < o.hd + R)
      continue;
    return true;
  }
  if (room && room.walls) {
    for (const w of room.walls.values()) {
      if (Math.hypot(tx - w.x, tz - w.z) > 3.2) continue;
      const c = Math.cos(-w.ry), sn = Math.sin(-w.ry);
      const lx = (tx - w.x) * c - (tz - w.z) * sn;
      const lz = (tx - w.x) * sn + (tz - w.z) * c;
      const cx = (bot.x - w.x) * c - (bot.z - w.z) * sn;
      const cz = (bot.x - w.x) * sn + (bot.z - w.z) * c;
      const insideNow = Math.abs(cx) < 1.7 && Math.abs(cz) < 0.7;
      if (!insideNow && Math.abs(lx) < 1.7 && Math.abs(lz) < 0.7) return true;
      if (!insideNow && segmentHitsWall(bot.x, bot.z, tx, tz, w)) return true;
    }
  }
  return false;
}
function botMove(room, bot, nx, nz) {
  const total = Math.hypot(nx - bot.x, nz - bot.z);
  const steps = Math.max(1, Math.ceil(total / 0.35)); /* sem tunelar */
  const sx = (nx - bot.x) / steps, sz = (nz - bot.z) / steps;
  let moved = false;
  for (let i = 0; i < steps; i++) {
    const tx = bot.x + sx, tz = bot.z + sz;
    if (!botBlockedAt(room, bot, tx, tz)) { bot.x = tx; bot.z = tz; moved = true; }
    else if (!botBlockedAt(room, bot, tx, bot.z)) { bot.x = tx; moved = true; }
    else if (!botBlockedAt(room, bot, bot.x, tz)) { bot.z = tz; moved = true; }
    else break; /* preso de verdade: quem chama faz a manobra de saida */
  }
  return moved;
}
/* BOT PRESO NA PAREDE (Vice v22:20) no servidor: mesmo desvio do
   cliente — testa os lados com a colisao real e contorna pelo livre,
   sem banir/atravessar nada. */
function botStartUnstuck(room, bot, wantX, wantZ, now) {
  const cands = [[-wantZ, wantX], [wantZ, -wantX],
    [-wantZ - wantX * 0.7, wantX - wantZ * 0.7],
    [wantZ - wantX * 0.7, -wantX - wantZ * 0.7], [-wantX, -wantZ]];
  let best = cands[0], bestScore = -1;
  cands.forEach((c, i) => {
    const l = Math.hypot(c[0], c[1]) || 1, cx = c[0] / l, cz = c[1] / l;
    let free = 0;
    for (const d of [0.8, 1.6, 2.4])
      if (!botBlockedAt(room, bot, bot.x + cx * d, bot.z + cz * d)) free = d;
    let score = free / 2.4 - (i === 4 ? 0.35 : i * 0.02);
    if (bot.aiUnstuckSide &&
        cx * bot.aiUnstuckSide[0] + cz * bot.aiUnstuckSide[1] > 0.5)
      score += 0.6; /* mesmo lado: sem vai-e-volta */
    if (score > bestScore) { bestScore = score; best = [cx, cz]; }
  });
  bot.aiUnstuckDir = best;
  bot.aiUnstuckSide = best;
  bot.aiUnstuckWant = [wantX, wantZ];
  bot.aiUnstuckTX = bot.x + best[0] * 4.2 + wantX * 0.6;
  bot.aiUnstuckTZ = bot.z + best[1] * 4.2 + wantZ * 0.6;
  bot.aiUnstuckStartX = bot.x; bot.aiUnstuckStartZ = bot.z;
  bot.aiUnstuckUntil = now + 3200; /* ate passar do obstaculo */
  bot.aiStuckMs = 0; bot.aiAnchorMs = 0;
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
function publicAirOne(a) {
  return { id: a.id, x1: r2(a.x1), z1: r2(a.z1), x2: r2(a.x2), z2: r2(a.z2),
    y: AIR_Y, startAt: a.startAt, durMs: a.durMs, releaseAt: a.releaseAt,
    tx: r2(a.tx), tz: r2(a.tz), landAt: a.landAt, landed: !!a.landed,
    boxId: a.boxId || null };
}
function publicAir(room, now) {
  const list = (room.air && room.air.actives) || [];
  if (!list.length) return null;
  /* drops[] = todos; campos soltos = primeiro (compatibilidade) */
  return Object.assign(publicAirOne(list[0]),
    { drops: list.map(publicAirOne) });
}
function tickAirdrop(room, now) {
  if (!room.air) room.air = { count: 0, nextAt: room.createdAt + AIR_FIRST_MS, actives: [] };
  const air = room.air;
  if (!air.actives) air.actives = air.active ? [air.active] : [];
  const someonePlaying = [...room.players.values()].some((p) => p.started);
  for (const a of [...air.actives]) {
    if (!a.landed && now >= a.landAt) {
      a.landed = true;
      if (!room.lootBoxes) room.lootBoxes = new Map();
      const rnd = seededRand(room.seed + a.seq * 104729 + 17);
      const box = { id: "drop" + a.id, x: a.tx, z: a.tz, from: "✈️ DROP",
        items: dropLootItems(rnd), expiresAt: now + 180000, drop: true };
      room.lootBoxes.set(box.id, box);
      a.boxId = box.id;
      broadcastEvent(room, { kind: "lootbox", box: publicLootBox(box, now) });
      broadcastEvent(room, { kind: "airdrop_landed", x: r2(a.tx), z: r2(a.tz) });
    }
    if (a.landed) {
      const box = a.boxId && room.lootBoxes && room.lootBoxes.get(a.boxId);
      if (!box || now > a.landAt + 180000)
        air.actives = air.actives.filter((x) => x !== a);
    }
  }
  air.active = air.actives[0] || null;
  if (air.actives.length) return;
  if (!someonePlaying || air.count >= AIR_MAX || now < air.nextAt) return;
  const zone = zoneAt(room, now);
  if (zone.r < 30) return;               // zona fechou demais: sem drop
  const rnd = seededRand(room.seed + air.count * 31337 + 5);
  air.count++;
  air.nextAt = now + AIR_EVERY_MS;
  const targets = [];
  for (let n = 0; n < AIR_PER_WAVE; n++) {
    let tx = zone.x, tz = zone.z;
    for (let tries = 0; tries < 40; tries++) {
      const ang = rnd() * Math.PI * 2;
      const rr = (0.25 + rnd() * 0.65) * Math.min(zone.r, 210);
      tx = clamp(zone.x + Math.sin(ang) * rr, -MAP_HALF + 18, MAP_HALF - 18);
      tz = clamp(zone.z + Math.cos(ang) * rr, -MAP_HALF + 18, MAP_HALF - 18);
      const clearHouse = mapGeo(room.mapId).houses
        .every((h) => Math.hypot(h.x - tx, h.z - tz) > 13);
      const spread = targets.every((t) => Math.hypot(t[0] - tx, t[1] - tz) > 75);
      if (clearHouse && spread) break;
    }
    targets.push([tx, tz]);
    const ang = rnd() * Math.PI * 2;
    const dx = Math.sin(ang), dz = Math.cos(ang), half = 340;
    const durMs = Math.round((half * 2) / AIR_SPEED * 1000);
    const seq = air.count * 10 + n;
    air.actives.push({
      id: seq + "-" + (room.seed % 100000), seq,
      x1: tx - dx * half, z1: tz - dz * half,
      x2: tx + dx * half, z2: tz + dz * half,
      startAt: now + n * 3500, durMs,
      releaseAt: now + n * 3500 + durMs / 2,
      tx, tz, landAt: now + n * 3500 + durMs / 2 + AIR_FALL_MS,
      landed: false, boxId: null
    });
  }
  air.active = air.actives[0] || null;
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
  /* bots inimigos/solo pousam ESPALHADOS NO MATO: ancoras em campo
     aberto, longe das casas/vilas, da rota alcancavel e umas das outras */
  const enemyTeams = [...new Set(botTeams.filter((tk) =>
    tk && !humanTeams.includes(tk)))];
  const soloBotCount = botTeams.filter((tk) => !tk).length;
  const fieldSpots = pickFieldSpots(enemyTeams.length + soloBotCount,
    room.plane, humans.map((h) => [h.x, h.z]), room.mapId);
  enemyTeams.forEach((tk, i) => { teamAnchor[tk] = fieldSpots[i]; });
  let fieldIdx = enemyTeams.length;
  let bi = 0;
  while (room.players.size < RANKED_TOTAL) {
    const bot = newPlayer(room, RANKED_BOT_NAMES[bi % RANKED_BOT_NAMES.length],
      [0x2e9bff,0x37d67a,0xff4757,0xb45cff,0x17c3c3,0xffd23e][bi % 6]);
    bot.bot = true;
    bot.started = true;
    /* BOT CAI SO DE PISTOLA (pedido do Vice): arma forte so pegando
       loot nas casas/drop, igual jogador */
    bot.weapon = "pistola";
    bot.aiBar = [null, null]; /* 2 longas + pistola, igual jogador */
    bot.aiWeapon2 = null;
    bot.teamId = botTeams[bi] || ("solo-" + bot.id);
    const isMate = humanTeams.includes(bot.teamId);
    let anchor = teamAnchor[bot.teamId];
    if (!anchor) { /* bot solo: cada um no seu ponto do mato */
      anchor = fieldSpots[fieldIdx++] ||
        pickFieldSpots(1, room.plane, humans.map((h) => [h.x, h.z]), room.mapId)[0];
      teamAnchor[bot.teamId] = anchor;
    }
    if (isMate) { /* companheiro de humano continua caindo perto dele */
      bot.x = clamp(anchor[0] + (Math.random() * 2 - 1) * 14, -MAP_HALF + 16, MAP_HALF - 16);
      bot.z = clamp(anchor[1] + (Math.random() * 2 - 1) * 14, -MAP_HALF + 16, MAP_HALF - 16);
    } else {
      /* membro da equipe inimiga: 8-16m da ancora, tambem no mato */
      let bx = anchor[0], bz = anchor[1];
      for (let tries = 0; tries < 24; tries++) {
        const a = Math.random() * Math.PI * 2, rr = 8 + Math.random() * 8;
        const cx = clamp(anchor[0] + Math.sin(a) * rr, -MAP_HALF + 16, MAP_HALF - 16);
        const cz = clamp(anchor[1] + Math.cos(a) * rr, -MAP_HALF + 16, MAP_HALF - 16);
        bx = cx; bz = cz;
        if (fieldSpotOk(cx, cz, room.plane, [], true, room.mapId)) break;
      }
      bot.x = bx; bot.z = bz;
    }
    bot.dropField = !isMate;
    bot.aiTx = bot.x; bot.aiTz = bot.z; bot.aiPath = [];
    bot.aiThinkAt = now + Math.random() * 700;
    bot.aiShotAt = now + 2500 + Math.random() * 3000;
    bot.aiKits = 0; bot.aiGrenades = 0;
    bot.aiIce = 0; bot.aiFlank = Math.random() < 0.5 ? -1 : 1;
    bot.vest = 0; bot.helm = 0; /* sem colete/capacete ao cair */
    bot.vestDur = 0; bot.helmDur = 0;
    bot.inv = cleanInv({ kits: 0, grenades: 0, ice: 0,
                         ammo: 36, ammoType: "hg" });
    bot.character = CHARACTERS[(Math.random() * CHARACTERS.length) | 0];
    bot.cosmetics = { skin:null, gun:null, guns:{}, title:null,
      character: bot.character,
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
    p.likedTargets = {}; p.dmgDealt = 0;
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
                         plane:publicPlane(room), seed:room.seed,
                         map:room.mapId || "ilha" });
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
                 dmg: Math.round(p.dmgDealt || 0),
                 quit, penalty, seconds, quitReason: quit ? (opts.reason || "saiu") : null,
                 total:r.total, real:r.real, bots:r.bots, seconds,
                 matchId:r.matchId, mode:r.mode || "solo",
                 teamPlace:teamPlace || place, teamCount:teamCount || r.total };
  shop.applyRankedOnline(p.sessionToken,
    { matchId:r.matchId, place, kills:p.kills, capas:p.capas || 0, seconds,
      dmg:Math.round(p.dmgDealt || 0), total:r.total,
      teamPlace:teamPlace || place, teamCount:teamCount || r.total,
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


/* ===== CONTRA SQUAD 4x4 online (servidor manda) =====
   Fila publica ou sala com codigo (lider inicia), completa com bots
   ate 8 equilibrando azul/vermelho. Fases: compra -> contagem ->
   luta -> fim da rodada. Moedas/compras/placar validados aqui;
   sem aviao, sem gas, sem caixa de loot, sem caido/levantar. */
function publicCs(room, now) {
  const c = room.cs;
  if (!c) return null;
  const alive = (team) => [...room.players.values()]
    .filter((p) => p.csTeam === team && p.alive).length;
  return { state:c.state, phase:c.phase || null, round:c.round || 0,
    scoreBlue:c.scoreBlue || 0, scoreRed:c.scoreRed || 0,
    arena:c.arena || 0, matchId:c.matchId,
    queueEndsAt:c.queueEndsAt || 0, phaseEndsAt:c.phaseEndsAt || 0,
    startedAt:c.startedAt || 0, serverNow:now || Date.now(),
    real:[...room.players.values()].filter((p) => !p.bot).length,
    bots:[...room.players.values()].filter((p) => p.bot).length,
    total:CS_TOTAL, leaderId:c.leaderId || null,
    privateRoom:!!c.privateRoom, lastWinner:c.lastWinner || null,
    aliveBlue:alive("blue"), aliveRed:alive("red"),
    deaths:(c.deaths || []).slice(-12) };
}
function csTeamCounts(room) {
  const out = { blue:0, red:0 };
  for (const p of room.players.values())
    if (p.csTeam) out[p.csTeam]++;
  return out;
}
function csAssignTeam(room, p) {
  const counts = csTeamCounts(room);
  p.csTeam = counts.blue <= counts.red ? "blue" : "red";
  p.teamId = "cs-" + p.csTeam;
  return p.csTeam;
}
function csInitPlayer(p) {
  p.csCoins = CS_START_COINS;
  p.csKills = 0; p.csDeaths = 0; p.csDmg = 0; p.csCapas = 0;
  p.csReady = false; p.csAwarded = false;
  p.csDiedRound = false; p.csDiedPrev = false;
  p.csEquip = csDefaultEquip();
  p.csEquipVersion = 1;
  csSyncInv(p);
}
function csBuyApply(room, p, itemId) {
  const c = room.cs;
  const item = CS_ITEMS[itemId];
  if (!c || c.state !== "playing" || c.phase !== "buy")
    return { ok:false, error:"fora_da_compra" };
  if (!item) return { ok:false, error:"item_invalido" };
  if (!p.alive) return { ok:false, error:"morto" };
  if ((p.csCoins || 0) < item.price)
    return { ok:false, error:"sem_moedas", coins:p.csCoins || 0 };
  const e = p.csEquip || (p.csEquip = csDefaultEquip());
  if (itemId === "gelo" && e.ice >= 9) return { ok:false, error:"cheio" };
  if (itemId === "granada" && e.grenades >= 9) return { ok:false, error:"cheio" };
  if (itemId === "kit" && e.kits >= 9) return { ok:false, error:"cheio" };
  p.csCoins -= item.price;
  if (item.weapon) {
    if (!e.bar.includes(item.weapon)) {
      const empty = e.bar.indexOf(null);
      if (empty >= 0) e.bar[empty] = item.weapon;
      else {
        const cur = e.bar.indexOf(p.weapon);
        e.bar[cur >= 0 ? cur : 0] = item.weapon;
      }
    }
    p.weapon = item.weapon;
  }
  if (item.ammo) for (const k of Object.keys(item.ammo))
    e.reserve[k] = Math.min(400, (e.reserve[k] || 0) + item.ammo[k]);
  if (itemId === "gelo") e.ice++;
  if (itemId === "granada") e.grenades++;
  if (itemId === "kit") e.kits++;
  if (itemId === "colete") {
    e.vest = Math.max(e.vest, 2);
    p.vest = e.vest; p.vestDur = armorMaxDur("vest", e.vest);
    p.armorResetUntil = Date.now() + 1500;
  }
  if (itemId === "capacete") {
    e.helm = Math.max(e.helm, 2);
    p.helm = e.helm; p.helmDur = armorMaxDur("helm", e.helm);
    p.armorResetUntil = Date.now() + 1500;
  }
  p.csEquipVersion = (p.csEquipVersion || 0) + 1;
  csSyncInv(p);
  return { ok:true, item:itemId, coins:p.csCoins,
           equip:csEquipPublic(p), equipVersion:p.csEquipVersion,
           weapon:p.weapon, vest:p.vest, helm:p.helm };
}
function csBotBuy(room, bot) {
  const e = bot.csEquip;
  const tryBuy = (id) => csBuyApply(room, bot, id).ok;
  const longs = e.bar.filter(Boolean);
  if (!longs.length) {
    if (bot.csCoins >= 1500 && Math.random() < 0.35) tryBuy("awm");
    else if (bot.csCoins >= 900 && Math.random() < 0.6) tryBuy("scar");
    else if (bot.csCoins >= 700) tryBuy("rifle");
    else if (bot.csCoins >= 600 && Math.random() < 0.5) tryBuy("mp40");
    else if (bot.csCoins >= 500 && Math.random() < 0.5) tryBuy("escopeta");
    else if (bot.csCoins >= 400) tryBuy("ump");
  } else if (longs.length === 1 && bot.csCoins >= 900 &&
             Math.random() < 0.45) {
    tryBuy(longs[0] === "ump" || longs[0] === "mp40" ||
           longs[0] === "escopeta" ? "rifle" : "ump");
  }
  if (e.vest < 2) tryBuy("colete");
  if (e.helm < 2 && Math.random() < 0.8) tryBuy("capacete");
  if (e.kits < 1) tryBuy("kit");
  if (e.ice < 2) tryBuy("gelo");
  if (e.grenades < 1 && Math.random() < 0.7) tryBuy("granada");
  if (bot.csCoins >= 300) tryBuy("municao");
  if (e.kits < 2 && Math.random() < 0.6) tryBuy("kit");
}
function csResetRound(room, now) {
  const c = room.cs;
  c.phase = "buy";
  c.phaseEndsAt = now + CS_BUY_MS;
  c.lastWinner = c.round > 1 ? c.lastWinner : null;
  if (room.walls) room.walls.clear();
  if (room.lootBoxes) room.lootBoxes.clear();
  if (room.marks) room.marks.clear();
  const slotIdx = { blue:0, red:0 };
  for (const p of room.players.values()) {
    if (!p.csTeam) csAssignTeam(room, p);
    const idx = slotIdx[p.csTeam]++;
    const spawn = csSpawn(p.csTeam, idx);
    p.x = spawn[0]; p.z = spawn[1]; p.y = 0;
    p.ry = p.csTeam === "blue" ? Math.PI / 2 : -Math.PI / 2;
    p.hp = MAX_HP; p.ep = 0; p.alive = true; p.started = true;
    p.drop = 0; p.pose = 0; p.speed = 0; p.firing = false;
    p.downed = false; p.bleedHp = 0; p.downedUntil = 0;
    p.reviveBy = null; p.reviveUntil = 0;
    p.respawnAt = 0; p.emote = null; p.emoteUntil = 0;
    p.csReady = false; p.csDiedRound = false;
    p.abilityReadyAt = 0; p.abilityUntil = 0;
    p.backpack = 0; p.scope = 0;
    const e = p.csEquip || (p.csEquip = csDefaultEquip());
    if (p.csDiedPrev) {
      /* morreu na rodada passada: perde armas longas e protecao;
         pistola, consumiveis e municao ficam */
      e.bar = [null, null]; e.vest = 0; e.helm = 0;
    }
    p.csDiedPrev = false;
    p.vest = e.vest; p.helm = e.helm;
    p.vestDur = e.vest ? Math.max(p.vestDur || 0, 1) : 0;
    if (e.vest && (!p.vestDur || p.vestDur > armorMaxDur("vest", e.vest)))
      p.vestDur = armorMaxDur("vest", e.vest);
    p.helmDur = e.helm ? Math.max(p.helmDur || 0, 1) : 0;
    if (e.helm && (!p.helmDur || p.helmDur > armorMaxDur("helm", e.helm)))
      p.helmDur = armorMaxDur("helm", e.helm);
    p.armorResetUntil = now + 1500;
    const longs = e.bar.filter(Boolean);
    if (!longs.includes(p.weapon)) p.weapon = longs[0] || "pistola";
    p.csEquipVersion = (p.csEquipVersion || 0) + 1;
    csSyncInv(p);
    if (p.bot) {
      p.aiThinkAt = now + Math.random() * 500;
      p.aiShotAt = now + 1500 + Math.random() * 1500;
      p.aiFlank = Math.random() < 0.5 ? -1 : 1;
      p.aiPath = [];
    }
  }
  for (const p of room.players.values()) if (p.bot) csBotBuy(room, p);
  broadcastEvent(room, { kind:"cs_phase", cs:publicCs(room, now) });
  broadcast(room, snapshot(room, now));
}
function csDifficulty(room) {
  const pts = [...room.players.values()].filter((p) => !p.bot)
    .map((p) => p.cosmetics && p.cosmetics.counterSquad
      ? p.cosmetics.counterSquad.points : 1000);
  const avg = pts.length ? pts.reduce((a, b) => a + b, 0) / pts.length : 1000;
  const k = Math.max(0, Math.min(1, (avg - 1000) / 2600));
  return { aim:0.24 + k * 0.34, dmg:0.72 + k * 0.62 };
}
function csMakeBot(room, team, bi) {
  const bot = newPlayer(room,
    RANKED_BOT_NAMES[(bi + ((Math.random() * 7) | 0)) % RANKED_BOT_NAMES.length],
    team === "blue" ? 0x2e9bff : 0xff4757);
  bot.bot = true;
  bot.started = true;
  bot.csTeam = team;
  bot.teamId = "cs-" + team;
  bot.character = CHARACTERS[(Math.random() * CHARACTERS.length) | 0];
  bot.cosmetics = { skin:null, pants:null, gun:null, guns:{}, title:null,
    character:bot.character, level:20 + ((Math.random() * 60) | 0),
    influencer:false, nameColor:null,
    ranked:rankFromPoints(1000 + ((Math.random() * 1600) | 0)),
    counterSquad:rankFromPoints(1000 + ((Math.random() * 1600) | 0)) };
  csInitPlayer(bot);
  return bot;
}
function startCs(room, now) {
  const c = room.cs;
  if (!c || c.state === "playing") return;
  const humans = [...room.players.values()].filter((p) => !p.bot);
  if (!humans.length) return;
  /* equilibra humanos: ninguem fica 4x0 de gente real */
  humans.forEach((p) => { p.csTeam = null; });
  humans.forEach((p) => csAssignTeam(room, p));
  let bi = 0;
  for (const team of ["blue", "red"]) {
    while (csTeamCounts(room)[team] < 4) {
      const bot = csMakeBot(room, team, bi++);
      room.players.set(bot.id, bot);
    }
  }
  for (const p of room.players.values()) {
    if (p.csCoins == null || c.state !== "playing") csInitPlayer(p);
    p.kills = 0; p.deaths = 0; p.capas = 0; p.dmgDealt = 0;
    p.likedTargets = {}; p.quit = false; p.place = 0;
  }
  const diff = csDifficulty(room);
  c.botAim = diff.aim; c.botDmg = diff.dmg;
  c.state = "playing";
  c.round = 1; c.scoreBlue = 0; c.scoreRed = 0;
  c.deaths = []; c.lastWinner = null;
  c.startedAt = now;
  room.plane = null; room.air = null;
  broadcastEvent(room, { kind:"cs_start", cs:publicCs(room, now) });
  csResetRound(room, now);
}
function csAward(room, p, opts) {
  const c = room.cs;
  if (!c || p.bot || p.csAwarded) return;
  p.csAwarded = true;
  const now = Date.now();
  const seconds = Math.max(0, Math.floor((now - (c.startedAt || now)) / 1000));
  const base = { kind:"cs_result", matchId:c.matchId,
    won:!!opts.won, draw:!!opts.draw, quit:!!opts.quit,
    scoreBlue:c.scoreBlue, scoreRed:c.scoreRed,
    rounds:c.round, team:p.csTeam, kills:p.csKills || 0,
    deaths:p.csDeaths || 0, capas:p.csCapas || 0,
    dmg:Math.round(p.csDmg || 0), seconds };
  shop.applyCsOnline(p.sessionToken, Object.assign({}, base))
    .then((res) => sseSend(p, { type:"event",
      ev:Object.assign(base, { result:res || null, guest:!res }) }))
    .catch(() => sseSend(p, { type:"event",
      ev:Object.assign(base, { result:null, guest:true }) }));
}
function csFinish(room, now) {
  const c = room.cs;
  if (!c || c.state !== "playing") return;
  let winner = null;
  if (c.scoreBlue > c.scoreRed) winner = "blue";
  else if (c.scoreRed > c.scoreBlue) winner = "red";
  else {
    const sum = (team, k) => [...room.players.values()]
      .filter((p) => p.csTeam === team)
      .reduce((a, p) => a + (p[k] || 0), 0);
    const kb = sum("blue", "csKills"), kr = sum("red", "csKills");
    if (kb > kr) winner = "blue";
    else if (kr > kb) winner = "red";
    else {
      const db = sum("blue", "csDmg"), dr = sum("red", "csDmg");
      if (db > dr) winner = "blue";
      else if (dr > db) winner = "red";
    }
  }
  c.state = "finished";
  c.phase = "finished";
  c.phaseEndsAt = 0;
  c.winner = winner;
  for (const p of room.players.values())
    if (!p.bot) csAward(room, p,
      { won:winner && p.csTeam === winner, draw:!winner });
  broadcastEvent(room, { kind:"cs_end", winner,
    cs:publicCs(room, now) });
  broadcast(room, snapshot(room, now));
}
function csEndRound(room, winner, reason, now) {
  const c = room.cs;
  if (!c || c.state !== "playing" || c.phase !== "fight") return;
  if (winner === "blue") c.scoreBlue++;
  else if (winner === "red") c.scoreRed++;
  c.lastWinner = winner || "draw";
  for (const p of room.players.values()) {
    p.csDiedPrev = !!p.csDiedRound;
    p.csCoins = (p.csCoins || 0) + (!winner ? CS_DRAW_COINS
      : p.csTeam === winner ? CS_WIN_COINS : CS_LOSS_COINS);
    p.firing = false;
  }
  c.phase = "roundEnd";
  c.phaseEndsAt = now + CS_ROUND_END_MS;
  broadcastEvent(room, { kind:"cs_round_end", winner:winner || null,
    reason:reason || "eliminacao", cs:publicCs(room, now) });
  broadcast(room, snapshot(room, now));
}
function csCheckRoundEnd(room, now) {
  const c = room.cs;
  if (!c || c.state !== "playing" || c.phase !== "fight") return;
  const alive = (team) => [...room.players.values()]
    .filter((p) => p.csTeam === team && p.alive).length;
  const ab = alive("blue"), ar = alive("red");
  if (ab === 0 && ar === 0) csEndRound(room, null, "empate", now);
  else if (ab === 0) csEndRound(room, "red", "eliminacao", now);
  else if (ar === 0) csEndRound(room, "blue", "eliminacao", now);
}
function csOnDeath(room, victim, killer, now) {
  const c = room.cs;
  if (!c) return;
  victim.csDeaths = (victim.csDeaths || 0) + 1;
  victim.csDiedRound = true;
  if (killer && killer.id !== victim.id &&
      killer.csTeam && killer.csTeam !== victim.csTeam) {
    killer.csKills = (killer.csKills || 0) + 1;
    killer.csCoins = (killer.csCoins || 0) + CS_KILL_COINS;
  }
  if (!c.deaths) c.deaths = [];
  c.deaths.push({ victimId:victim.id, victimName:victim.name,
    victimTeam:victim.csTeam,
    killerId:killer ? killer.id : null,
    killerName:killer ? killer.name : null,
    round:c.round, at:now });
  if (c.deaths.length > 40) c.deaths = c.deaths.slice(-40);
  csCheckRoundEnd(room, now);
}
function csQuit(room, p, now, reason) {
  const c = room.cs;
  if (!c || p.bot) return null;
  if (c.state !== "playing") return null;
  csAward(room, p, { won:false, draw:false, quit:true });
  broadcastEvent(room, { kind:"cs_quit", id:p.id, name:p.name,
                         team:p.csTeam, reason:reason || "saiu" });
  /* bot entra no lugar pra manter o 4x4 ate o fim */
  const bot = csMakeBot(room, p.csTeam || "blue",
                        (Math.random() * 18) | 0);
  bot.name = "Bot " + p.name;
  bot.x = p.x; bot.z = p.z; bot.y = 0; bot.ry = p.ry;
  bot.hp = Math.max(1, p.hp); bot.alive = !!p.alive;
  bot.csCoins = p.csCoins || 0;
  bot.csKills = p.csKills || 0; bot.csDeaths = p.csDeaths || 0;
  bot.csDmg = p.csDmg || 0; bot.csCapas = p.csCapas || 0;
  bot.csDiedRound = !!p.csDiedRound; bot.csDiedPrev = !!p.csDiedPrev;
  bot.csEquip = JSON.parse(JSON.stringify(p.csEquip || csDefaultEquip()));
  bot.weapon = p.weapon; bot.vest = p.vest; bot.helm = p.helm;
  bot.vestDur = p.vestDur; bot.helmDur = p.helmDur;
  bot.character = p.character;
  csSyncInv(bot);
  room.players.set(bot.id, bot);
  return { quit:true };
}
function csSetPhase(room, phase, now, dur) {
  const c = room.cs;
  c.phase = phase;
  c.phaseEndsAt = now + dur;
  broadcastEvent(room, { kind:"cs_phase", cs:publicCs(room, now) });
  broadcast(room, snapshot(room, now));
}
function tickCs(room, now) {
  const c = room.cs;
  if (!c) return;
  const humans = [...room.players.values()].filter((p) => !p.bot);
  if (c.state === "queue") {
    if (humans.length >= CS_TOTAL || now >= c.queueEndsAt)
      startCs(room, now);
    return;
  }
  if (c.state !== "playing") return;
  if (!humans.length) { rooms.delete(room.code); return; }
  if (c.phase === "buy") {
    const allReady = humans.length > 0 &&
      humans.every((p) => p.csReady || !p.alive);
    if (allReady || now >= c.phaseEndsAt)
      csSetPhase(room, "count", now, CS_COUNT_MS);
  } else if (c.phase === "count") {
    if (now >= c.phaseEndsAt) {
      for (const p of room.players.values())
        if (p.bot) p.aiShotAt = Math.max(p.aiShotAt || 0,
                                         now + 700 + Math.random() * 900);
      csSetPhase(room, "fight", now, CS_FIGHT_MS);
    }
  } else if (c.phase === "fight") {
    tickCsBots(room, now);
    if (c.phase === "fight" && now >= c.phaseEndsAt) {
      const alive = (team) => [...room.players.values()]
        .filter((p) => p.csTeam === team && p.alive);
      const ab = alive("blue"), ar = alive("red");
      let winner = null;
      if (ab.length > ar.length) winner = "blue";
      else if (ar.length > ab.length) winner = "red";
      else {
        const hp = (list) => list.reduce((a, p) => a + Math.max(0, p.hp), 0);
        if (hp(ab) > hp(ar)) winner = "blue";
        else if (hp(ar) > hp(ab)) winner = "red";
      }
      csEndRound(room, winner, "tempo", now);
    }
  } else if (c.phase === "roundEnd") {
    if (now >= c.phaseEndsAt) {
      if (c.scoreBlue >= 4 || c.scoreRed >= 4 || c.round >= 7)
        csFinish(room, now);
      else {
        c.round++;
        c.arena = (c.arena + 1) % CS_ARENA_HALF.length;
        csResetRound(room, now);
      }
    }
  }
}
function tickCsBots(room, now) {
  const c = room.cs;
  if (!c || c.phase !== "fight") return;
  for (const bot of room.players.values()) {
    if (!bot.bot || !bot.alive) continue;
    bot.lastSeen = now;
    const wpn = BOT_WPN[bot.weapon] || BOT_WPN.pistola;
    /* alvo: inimigo visivel mais perto */
    let target = null, best = 1e9, hidden = null, hiddenD = 1e9;
    for (const other of room.players.values()) {
      if (other.id === bot.id || !other.alive || !other.started) continue;
      if (other.csTeam === bot.csTeam) continue;
      const d = Math.hypot(other.x - bot.x, other.z - bot.z);
      if (d < hiddenD) { hiddenD = d; hidden = other; }
      if (d <= wpn.range + 18 &&
          serverLOS(room, bot.x, bot.z, other.x, other.z,
                    poseEyeY(bot), poseTargetY(other)) && d < best) {
        best = d; target = other;
      }
    }
    /* kit / gelo / habilidade */
    const e = bot.csEquip || csDefaultEquip();
    if (bot.hp < 95 && e.kits > 0 && now >= (bot.aiHealAt || 0)) {
      bot.aiHealAt = now + 5000;
      e.kits--; csSyncInv(bot);
      bot.hp = Math.min(MAX_HP, bot.hp +
        (charOf(bot) === "medico" ? 130 : 100));
      broadcastEvent(room, { kind:"heal", id:bot.id });
      broadcastEvent(room, { kind:"hp", id:bot.id,
        hp:Math.ceil(bot.hp), alive:true, downed:false });
    }
    if (bot.hp < 75 && target && e.ice > 0 &&
        now >= (bot.aiIceAt || 0) && Math.random() < 0.5) {
      bot.aiIceAt = now + 6000;
      e.ice--; csSyncInv(bot);
      if (!room.walls) room.walls = new Map();
      const dx = target.x - bot.x, dz = target.z - bot.z;
      const d = Math.hypot(dx, dz) || 1;
      const wall = { id:crypto.randomBytes(6).toString("hex"),
        ownerId:bot.id,
        x:clamp(bot.x + dx / d * 1.6, -CS_BOUNDS.x + 1, CS_BOUNDS.x - 1),
        z:clamp(bot.z + dz / d * 1.6, -CS_BOUNDS.z + 1, CS_BOUNDS.z - 1),
        ry:Math.atan2(dx, dz),
        hp:charOf(bot) === "gelador" ? 450 : ICE_HP,
        expiresAt:now + ICE_TTL_MS };
      room.walls.set(wall.id, wall);
      broadcastEvent(room, { kind:"icewall", wall:publicWall(wall, now) });
    }
    if (now >= (bot.abilityReadyAt || 0) && target && best < 34 &&
        Math.random() < 0.25) {
      const ch = charOf(bot);
      bot.abilityReadyAt = now + (ABILITY_CD[ch] || 30000);
      bot.abilityUntil = now + ABILITY_DUR_MS;
      if (ch === "medico") bot.hp = Math.min(MAX_HP, bot.hp + 60);
      if (ch === "cogumelo") bot.ep = Math.min(MAX_EP, (bot.ep || 0) + 100);
      broadcastEvent(room, { kind:"ability", id:bot.id, character:ch });
    }
    /* movimento: ideal da arma com strafe; sem alvo, avanca pra base
       inimiga pela sua faixa (z do spawn), contornando obstaculo */
    const dt = 0.1;
    let mx = 0, mz = 0, wantSpeed = 0;
    const foeBaseX = bot.csTeam === "blue" ? 30 : -30;
    if (target) {
      const dx = target.x - bot.x, dz = target.z - bot.z;
      const d = Math.hypot(dx, dz) || 1;
      bot.ry = Math.atan2(dx, dz);
      const ideal = wpn.ideal;
      if (d > ideal[1]) { mx = dx / d; mz = dz / d; wantSpeed = 7.4; }
      else if (d < ideal[0]) { mx = -dx / d; mz = -dz / d; wantSpeed = 6.2; }
      else {
        const side = Math.sin(now / 900 + (bot.aiFlank || 1) * 2) > 0 ? 1 : -1;
        mx = -dz / d * side; mz = dx / d * side; wantSpeed = 4.6;
      }
      bot.pose = d > 26 && Math.random() < 0.2 ? 1 : 0;
    } else if (hidden) {
      const laneZ = clamp(hidden.z, -20, 20);
      const tx = Math.abs(bot.x) < 6 ? foeBaseX : foeBaseX;
      const dx = tx - bot.x, dz = laneZ - bot.z;
      const d = Math.hypot(dx, dz) || 1;
      mx = dx / d; mz = dz / d; wantSpeed = 8.2;
      bot.ry = Math.atan2(mx, mz);
      bot.pose = 0;
      /* granada em quem se esconde perto */
      if (hiddenD < 20 && hiddenD > 6 && e.grenades > 0 &&
          now >= (bot.aiBoomAt || 0) && Math.random() < 0.3) {
        bot.aiBoomAt = now + 7000;
        e.grenades--; csSyncInv(bot);
        broadcastEvent(room, { kind:"boom", id:bot.id,
          x:r2(hidden.x), y:0.4, z:r2(hidden.z) });
        for (const other of room.players.values()) {
          if (!other.alive || other.csTeam === bot.csTeam) continue;
          const dist = Math.hypot(other.x - hidden.x, other.z - hidden.z);
          if (dist <= 8 && serverLOS(room, hidden.x, hidden.z,
              other.x, other.z, 0.8, poseTargetY(other),
              { strictIce:true }))
            damage(room, other, 25 + 145 * (1 - dist / 8),
                   bot, "granada", now, { from:[hidden.x, hidden.z] });
        }
      }
    }
    if (charOf(bot) === "corredor") wantSpeed *= 1.12;
    if ((bot.abilityUntil || 0) > now && charOf(bot) === "corredor")
      wantSpeed *= 1.45;
    if (wantSpeed > 0) {
      const nx = clamp(bot.x + mx * wantSpeed * dt,
                       -CS_BOUNDS.x + 0.6, CS_BOUNDS.x - 0.6);
      const nz = clamp(bot.z + mz * wantSpeed * dt,
                       -CS_BOUNDS.z + 0.6, CS_BOUNDS.z - 0.6);
      const moved = botMove(room, bot, nx, nz);
      if (!moved) {
        /* preso: desvia de lado */
        botMove(room, bot,
          clamp(bot.x - mz * wantSpeed * dt * (bot.aiFlank || 1),
                -CS_BOUNDS.x + 0.6, CS_BOUNDS.x - 0.6),
          clamp(bot.z + mx * wantSpeed * dt * (bot.aiFlank || 1),
                -CS_BOUNDS.z + 0.6, CS_BOUNDS.z - 0.6));
      }
      bot.speed = wantSpeed;
    } else bot.speed = 0;
    bot.grounded = true;
    /* tiro */
    bot.firing = false;
    if (target && best <= wpn.range && now >= (bot.aiShotAt || 0)) {
      bot.aiShotAt = now + wpn.rate * (0.85 + Math.random() * 0.5);
      bot.firing = true;
      broadcastEvent(room, { kind:"shot", id:bot.id, weapon:bot.weapon,
        gun:gunSkinFor(bot, bot.weapon),
        from:[r2(bot.x), 1.5, r2(bot.z)],
        to:[[r2(target.x), 1.3, r2(target.z)]] });
      let hitChance = (c.botAim || 0.3) *
        (best < 14 ? 1.15 : best > 38 ? 0.55 : 0.9) *
        (target.speed > 3 ? 0.74 : 1) *
        (target.pose === 2 ? 0.55 : target.pose === 1 ? 0.78 : 1);
      if (charOf(bot) === "atirador")
        hitChance *= ((bot.abilityUntil || 0) > now ? 1.8 : 1.3);
      if (Math.random() < hitChance) {
        const head = Math.random() < 0.12;
        damage(room, target,
          wpn.dmg * (c.botDmg || 1) * (0.85 + Math.random() * 0.35),
          bot, head ? "cabeca" : "tiro", now, { head });
      }
    }
  }
}
function newCsRoom(t, privateRoom) {
  const code = randCode();
  const room = { code, createdAt:t, seed:crypto.randomInt(1e9),
    mapId:pickNextMap(null), players:new Map(), walls:new Map(),
    marks:new Map(), lootBoxes:new Map(), plane:null, emptySince:0,
    cs:{ state:privateRoom ? "lobby" : "queue", phase:null,
      privateRoom:!!privateRoom, leaderId:null,
      matchId:"cs-" + Date.now().toString(36) + "-" +
        crypto.randomBytes(4).toString("hex"),
      queueEndsAt:t + CS_QUEUE_MS, phaseEndsAt:0, startedAt:0,
      round:0, scoreBlue:0, scoreRed:0,
      arena:crypto.randomInt(CS_ARENA_HALF.length),
      deaths:[], lastWinner:null, winner:null } };
  rooms.set(code, room);
  return room;
}
async function csAddHuman(room, body) {
  const p = newPlayer(room, body.name, body.color);
  p.sessionToken = body.sessionToken || null;
  const cos = await shop.cosmeticsForSession(body.sessionToken);
  if (cos) p.cosmetics = cos;
  applyCharacter(p, cos, body.character);
  csAssignTeam(room, p);
  csInitPlayer(p);
  room.players.set(p.id, p);
  if (!room.cs.leaderId) room.cs.leaderId = p.id;
  broadcastEvent(room, { kind:"join", id:p.id, name:p.name,
                         cs:publicCs(room, Date.now()) }, p.id);
  return p;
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
function botPathTo(bot, mapId, tx, tz) {
  const path = [];
  const fromHouse = insideHouse(bot.x, bot.z, mapId);
  const toHouse = insideHouse(tx, tz, mapId);
  /* comodo interno: cruzar a divisoria so pelo vao */
  const roomCross = (h, ax, az, bx, bz) => {
    if (!h || h.roomDoorX == null) return;
    const la = houseLocalOf(h, ax, az), lb = houseLocalOf(h, bx, bz);
    if ((la[0] - 1.7) * (lb[0] - 1.7) < 0)
      path.push([h.roomDoorX, h.roomDoorZ]);
  };
  if (fromHouse && fromHouse !== toHouse) {
    roomCross(fromHouse, bot.x, bot.z, fromHouse.doorX, fromHouse.doorZ);
    path.push([fromHouse.doorX, fromHouse.doorZ]);
  }
  if (toHouse && toHouse !== fromHouse) {
    path.push([toHouse.doorX, toHouse.doorZ]);
    roomCross(toHouse, toHouse.doorX, toHouse.doorZ, tx, tz);
  }
  if (fromHouse && fromHouse === toHouse)
    roomCross(fromHouse, bot.x, bot.z, tx, tz);
  path.push([tx, tz]);
  bot.aiPath = path;
  bot.aiTx = tx; bot.aiTz = tz;
}
const BOT_WPN_TIER = { pistola:1, uzi:2, mp40:3, ump:3, escopeta:3,
                       rifle:4, scar:5, fuzil:5, awm:6 };
function botSyncWeapon2(bot) {
  const longs = (bot.aiBar || []).filter(Boolean);
  bot.aiWeapon2 = bot.weapon === "pistola" ? (longs[0] || null)
    : (longs.find((w) => w !== bot.weapon) || "pistola");
  bot.inv = cleanInv(Object.assign({}, bot.inv,
    { weapons: bot.aiBar || [null, null] }));
}
function botCarryWeapon(bot, wk) {
  if (!wk || wk === "pistola" || !LONG_WEAPONS.includes(wk)) return true;
  if (!bot.aiBar) bot.aiBar = [null, null];
  if (!bot.aiBar.includes(wk)) {
    const empty = bot.aiBar.indexOf(null);
    if (empty >= 0) bot.aiBar[empty] = wk;
    else {
      const worst = (BOT_WPN_TIER[bot.aiBar[0]] || 0) <=
                    (BOT_WPN_TIER[bot.aiBar[1]] || 0) ? 0 : 1;
      if ((BOT_WPN_TIER[wk] || 0) < (BOT_WPN_TIER[bot.aiBar[worst]] || 0))
        return false;
      bot.aiBar[worst] = wk;
    }
  }
  if ((BOT_WPN_TIER[wk] || 0) >= (BOT_WPN_TIER[bot.weapon] || 0))
    bot.weapon = wk;
  botSyncWeapon2(bot);
  return true;
}
function botLootHouse(bot, now) {
  const roll = bot.weapon === "pistola" ? 0 : Math.random();
  if (roll < 0.3) { /* arma melhor / segunda arma (pistola: garante) */
    const pool = ["awm","fuzil","scar","mp40","rifle","ump","escopeta","uzi"];
    const w = pool[(Math.random() * pool.length) | 0];
    botCarryWeapon(bot, w);
  } else if (roll < 0.42) bot.aiKits = Math.min(3, (bot.aiKits || 0) + 1);
  else if (roll < 0.5) bot.ep = Math.min(MAX_EP, (bot.ep || 0) + epGain(bot));
  else if (roll < 0.65) {
    bot.vest = Math.min(4, (bot.vest || 0) + 1);
    bot.vestDur = armorMaxDur("vest", bot.vest);
  } else if (roll < 0.78) {
    bot.helm = Math.min(4, (bot.helm || 0) + 1);
    bot.helmDur = armorMaxDur("helm", bot.helm);
  } else if (roll < 0.9) bot.aiGrenades = Math.min(3, (bot.aiGrenades || 0) + 1);
  else bot.aiIce = Math.min(3, (bot.aiIce || 0) + 1);
  bot.inv = cleanInv({ kits:bot.aiKits || 0, grenades:bot.aiGrenades || 0,
    ice:bot.aiIce || 0, ammo:90, ammoType:"ar",
    weapons:bot.aiBar || [null, null] });
  bot.aiLootedAt = now;
}
/* LEVANTAR COMPANHEIRO estilo FF: barra de carregamento no cliente,
   servidor valida. Cancela se sair de perto, correr, atirar/usar item,
   apanhar ou cair (cancelRevivesBy). Completa = levanta com 80 HP. */
const REVIVE_MS = 4000, REVIVE_BOT_MS = 3500;
const REVIVE_RANGE = 3.6, REVIVE_KEEP_RANGE = 4.2;
function startRevive(room, target, reviver, now, dur) {
  target.reviveBy = reviver.id;
  target.reviveStartAt = now; target.reviveDur = dur;
  target.reviveUntil = now + dur;
  broadcastEvent(room, { kind:"revive_start", id:target.id, name:target.name,
                         byId:reviver.id, byName:reviver.name,
                         dur, until:target.reviveUntil, serverNow:now });
}
function cancelRevive(room, target, reason) {
  if (!target.reviveBy) return false;
  const byId = target.reviveBy;
  target.reviveBy = null; target.reviveUntil = 0;
  target.reviveStartAt = 0; target.reviveDur = 0;
  broadcastEvent(room, { kind:"revive_cancel", id:target.id,
                         name:target.name, byId, reason:reason || "cancelou" });
  return true;
}
function cancelRevivesBy(room, reviverId, reason) {
  for (const p of room.players.values())
    if (p.reviveBy === reviverId) cancelRevive(room, p, reason);
}
function tickRevives(room, now) {
  for (const p of room.players.values()) {
    if (!p.alive || !p.downed) continue;
    if (p.reviveBy) {
      const reviver = room.players.get(p.reviveBy);
      if (!reviver || !reviver.alive || reviver.downed)
        cancelRevive(room, p, "caiu");
      else if (Math.hypot(reviver.x - p.x, reviver.z - p.z) > REVIVE_KEEP_RANGE)
        cancelRevive(room, p, "longe");
      else if ((reviver.speed || 0) > 2.5)
        cancelRevive(room, p, "moveu");
      else if (now >= p.reviveUntil) {
        p.downed = false; p.hp = 80; p.bleedHp = 0; p.downedUntil = 0;
        p.reviveBy = null; p.reviveUntil = 0;
        p.reviveStartAt = 0; p.reviveDur = 0; p.pose = 0;
        broadcastEvent(room, { kind:"revived", id:p.id, name:p.name,
                               byId:reviver.id, byName:reviver.name });
        broadcastEvent(room, { kind:"hp", id:p.id, hp:80, alive:true, downed:false });
        continue;
      }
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
    /* bot longe de todo humano dorme: atualiza 1 a cada 4 ticks
       (passo maior compensa, velocidade igual) — ranqueada leve */
    if (!bot.downed) {
      let nearHuman = false;
      for (const q of room.players.values()) {
        if (q.bot || !q.alive) continue;
        const dx = q.x - bot.x, dz = q.z - bot.z;
        if (dx * dx + dz * dz < 100 * 100) { nearHuman = true; break; }
      }
      bot._stepMult = nearHuman ? 1 : 4;
      if (!nearHuman && ((room._botTick + botIdx) % 4) !== 0) continue;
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
        if (serverLOS(room, bot.x, bot.z, other.x, other.z, poseEyeY(bot), poseTargetY(other))) {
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
          bot.weapon = bot.aiWeapon2; botSyncWeapon2(bot);
        }
      }

      /* objetivo de movimento */
      const healing = bot.aiHealUntil && now < bot.aiHealUntil;
      if (downMate && (!target || bot.aiTargetD > 17)) {
        bot.aiGoal = "revive";
        if (downD > 2.6) botPathTo(bot, room.mapId, downMate.x, downMate.z);
      } else if (bot.hp < 72 && (bot.aiKits || 0) > 0 && !healing &&
                 (!target || bot.hp < 46 || bot.aiTargetD > 24)) {
        /* recua pra cobertura e usa kit */
        bot.aiGoal = "heal";
        if (!bot.aiHealUntil || now > bot.aiHealUntil + 4000) {
          bot.aiHealUntil = now + (charOf(bot) === "medico"
          ? ((bot.abilityUntil || 0) > now ? 1000 : 1900) : 2600);
          bot.aiKits--; bot.aiHealDone = false;
          const away = target
            ? Math.atan2(bot.x - target.x, bot.z - target.z)
            : Math.random() * Math.PI * 2;
          botPathTo(bot, room.mapId,
            clamp(bot.x + Math.sin(away) * 13, -MAP_HALF + 10, MAP_HALF - 10),
            clamp(bot.z + Math.cos(away) * 13, -MAP_HALF + 10, MAP_HALF - 10));
        }
      } else if (gasDanger) {
        bot.aiGoal = "zone";
        const a = Math.random() * Math.PI * 2;
        botPathTo(bot, room.mapId, zone.x + Math.sin(a) * Math.min(zone.r * 0.45, 60),
                       zone.z + Math.cos(a) * Math.min(zone.r * 0.45, 60));
      } else if (target) {
        bot.aiGoal = "fight";
        bot.aiPath = [];
        if (Math.random() < 0.3) bot.aiFlank *= -1; /* flanqueia */
        /* vida baixa + cobertura perto: encosta na parede/caixa/gelo */
        if (bot.hp < 105 && Math.random() < 0.55) {
          let cover = null, coverD = 26;
          for (const h of mapGeo(room.mapId).houses) {
            const d = Math.hypot(h.x - bot.x, h.z - bot.z);
            if (d < coverD) { coverD = d; cover = h; }
          }
          if (cover) {
            const awayA = Math.atan2(cover.x - target.x, cover.z - target.z);
            botPathTo(bot, room.mapId, cover.x + Math.sin(awayA) * 6.4,
                           cover.z + Math.cos(awayA) * 6.4);
            bot.aiCoverUntil = now + 1800 + Math.random() * 1600;
          }
        }
      } else {
        /* sem inimigo: drop perto > casa com loot > seguir equipe > zona */
        let dropBox = null;
        if (room.lootBoxes) for (const b of room.lootBoxes.values())
          if (b.drop && Math.hypot(b.x - bot.x, b.z - bot.z) <
              (bot.weapon === "pistola" ? 120 : 78)) dropBox = b;
        const mate = [...room.players.values()].find((p) =>
          !p.bot && p.alive && teamKeyOf(p) === teamKeyOf(bot));
        const mateD = mate ? Math.hypot(mate.x - bot.x, mate.z - bot.z) : 0;
        if (dropBox && dz < zone.r - 6) {
          bot.aiGoal = "drop";
          botPathTo(bot, room.mapId, dropBox.x, dropBox.z);
          bot.aiDropBoxId = dropBox.id;
        } else if (mate && mateD > 62) {
          bot.aiGoal = "follow";
          botPathTo(bot, room.mapId, mate.x + (Math.random() * 2 - 1) * 9,
                         mate.z + (Math.random() * 2 - 1) * 9);
        } else if (!bot.aiPath || !bot.aiPath.length) {
          /* casa mais perto dentro da zona: entra pela porta e pega loot */
          let house = null, houseD = 96;
          for (const h of mapGeo(room.mapId).houses) {
            if (h.idx === bot.aiLastHouse) continue;
            if (Math.hypot(h.x - zone.x, h.z - zone.z) > zone.r - 7) continue;
            const d = Math.hypot(h.x - bot.x, h.z - bot.z);
            if (d < houseD) { houseD = d; house = h; }
          }
          if (house && (bot.weapon === "pistola" || Math.random() < 0.82)) {
            bot.aiGoal = "loot";
            bot.aiLastHouse = house.idx;
            const inside = houseLocalPoint(house,
              (Math.random() * 2 - 1) * 2.4, (Math.random() * 2 - 1) * 1.8);
            bot.aiPath = [];
            if (!insideHouse(bot.x, bot.z, room.mapId))
              bot.aiPath.push([house.doorX, house.doorZ]);
            const inRoom = houseLocalOf(house, inside[0], inside[1])[0] > 1.7;
            if (inRoom) bot.aiPath.push([house.roomDoorX, house.roomDoorZ]);
            bot.aiPath.push(inside);
            if (inRoom) bot.aiPath.push([house.roomDoorX, house.roomDoorZ]);
            bot.aiPath.push([house.doorX, house.doorZ]);
            bot.aiLootAt = 0;
          } else {
            bot.aiGoal = "roam";
            const a = Math.random() * Math.PI * 2;
            const rad = Math.random() * Math.max(16, Math.min(zone.r, 190) * 0.7);
            botPathTo(bot, room.mapId, zone.x + Math.sin(a) * rad, zone.z + Math.cos(a) * rad);
          }
        }
      }
      /* granada em quem ta escondido atras de parede/gelo */
      if (hiddenNear && hiddenD >= 9 && hiddenD <= 30 &&
          (bot.aiGrenades || 0) > 0 && now >= (bot.aiBoomAt || 0) &&
          Math.random() < 0.6) {
        bot.aiGrenades--; bot.aiBoomAt = now + 9000;
        /* granada NAO teleporta pra dentro de casa: alvo escondido
           dentro de casa = explode na porta, do lado de fora, e a
           parede protege quem ta dentro (LOS no dano). */
        const hidHouse = insideHouse(hiddenNear.x, hiddenNear.z, room.mapId);
        const boomX = hidHouse ? hidHouse.doorX : hiddenNear.x;
        const boomZ = hidHouse ? hidHouse.doorZ : hiddenNear.z;
        broadcastEvent(room, { kind:"boom", id:bot.id,
          x:r2(boomX), y:0.4, z:r2(boomZ) });
        for (const other of room.players.values()) {
          if (!other.alive || !other.started || other.drop) continue;
          if (teamKeyOf(other) === teamKeyOf(bot)) continue;
          const d = Math.hypot(other.x - boomX, other.z - boomZ);
          if (d <= 8 && serverLOS(room, boomX, boomZ, other.x, other.z, 1.0, poseTargetY(other), { strictIce:true }))
            damage(room, other, 25 + 145 * (1 - d / 8), bot,
                   "granada", now, { from:[boomX, boomZ] });
        }
      }
      /* gelo de cobertura com vida baixa e inimigo olhando */
      if (target && bot.hp < 110 && (bot.aiIce || 0) > 0 &&
          now >= (bot.aiIceAt || 0) && bot.aiTargetD < 34 && room.walls) {
        bot.aiIce--; bot.aiIceAt = now + 9000;
        const a = Math.atan2(target.x - bot.x, target.z - bot.z);
        const gel = charOf(bot) === "gelador";
        const wall = { id:crypto.randomBytes(6).toString("hex"), ownerId:bot.id,
          x:bot.x + Math.sin(a) * 1.9, z:bot.z + Math.cos(a) * 1.9,
          ry:a, hp:gel ? 450 : ICE_HP,
          expiresAt:now + (gel ? 40000 : ICE_TTL_MS) };
        room.walls.set(wall.id, wall);
      }
    }

    /* cura terminou */
    if (bot.aiHealUntil && now >= bot.aiHealUntil && !bot.aiHealDone) {
      bot.aiHealDone = true;
      bot.hp = Math.min(MAX_HP, bot.hp + (charOf(bot) === "medico" ? 115 : 85));
      broadcastEvent(room, { kind:"heal", id:bot.id });
      broadcastEvent(room, { kind:"hp", id:bot.id, hp:Math.ceil(bot.hp),
                             alive:true, downed:false });
    }
    const healingNow = bot.aiHealUntil && now < bot.aiHealUntil;

    /* ---- movimento ---- */
    let mx = 0, mz = 0, speed = 6.3;
    const target = bot.aiTarget && bot.aiTarget.alive ? bot.aiTarget : null;
    if (bot.aiGoal === "revive" && bot.aiDownMate && bot.aiDownMate.downed) {
      const mate = bot.aiDownMate;
      const d = Math.hypot(mate.x - bot.x, mate.z - bot.z);
      if (d <= 2.8) {
        speed = 0; bot.pose = 1;
        if (!mate.reviveBy) startRevive(room, mate, bot, now, REVIVE_BOT_MS);
      } else { mx = (mate.x - bot.x) / d; mz = (mate.z - bot.z) / d; speed = 7.4; }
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
      speed = bot.hp < 60 ? 7.0 : 6.1;
      bot.ry = Math.atan2(target.x - bot.x, target.z - bot.z);
    } else if (bot.aiPath && bot.aiPath.length) {
      const [tx, tz] = bot.aiPath[0];
      const d = Math.hypot(tx - bot.x, tz - bot.z);
      if (d < 1.7) {
        bot.aiPath.shift();
        /* chegou dentro da casa: pega loot e sai pela porta */
        if (bot.aiGoal === "loot" && insideHouse(bot.x, bot.z, room.mapId) &&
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
        speed = bot.aiGoal === "zone" || bot.aiGoal === "drop" ? 7.8 : 6.9;
        bot.ry = Math.atan2(mx, mz);
      }
    }
    if (bot.aiUnstuckUntil && now < bot.aiUnstuckUntil && bot.aiUnstuckDir &&
        bot.aiUnstuckWant &&
        Math.hypot(bot.x - (bot.aiUnstuckStartX || bot.x),
                   bot.z - (bot.aiUnstuckStartZ || bot.z)) > 1.8 &&
        !botBlockedAt(room, bot, bot.x + bot.aiUnstuckWant[0] * 2,
                      bot.z + bot.aiUnstuckWant[1] * 2))
      bot.aiUnstuckUntil = 0; /* passou do obstaculo: retoma */
    if (bot.aiUnstuckUntil && now < bot.aiUnstuckUntil && bot.aiUnstuckDir) {
      let uwx = (bot.aiUnstuckTX || bot.x) - bot.x;
      let uwz = (bot.aiUnstuckTZ || bot.z) - bot.z;
      if (Math.hypot(uwx, uwz) < 0.7) {
        if (bot.aiUnstuckWant && botBlockedAt(room, bot,
              bot.x + bot.aiUnstuckWant[0] * 2,
              bot.z + bot.aiUnstuckWant[1] * 2)) {
          bot.aiUnstuckTX += (bot.aiUnstuckSide ? bot.aiUnstuckSide[0] : 0) * 4.2 +
                             bot.aiUnstuckWant[0] * 0.6;
          bot.aiUnstuckTZ += (bot.aiUnstuckSide ? bot.aiUnstuckSide[1] : 0) * 4.2 +
                             bot.aiUnstuckWant[1] * 0.6;
          bot.aiUnstuckStartX = bot.x; bot.aiUnstuckStartZ = bot.z;
          bot.aiUnstuckUntil = Math.max(bot.aiUnstuckUntil, now + 2500);
          uwx = bot.aiUnstuckTX - bot.x; uwz = bot.aiUnstuckTZ - bot.z;
        } else bot.aiUnstuckUntil = 0;
      }
      mx = uwx; mz = uwz;
      speed = Math.max(speed, 6.8);
      if (!target) bot.ry = Math.atan2(mx, mz);
    }
    if (charOf(bot) === "corredor") speed *= 1.12;
    if ((bot.abilityUntil || 0) > now && charOf(bot) === "corredor") speed *= 1.45;
    if (bot.alive && !bot.downed && now >= (bot.abilityReadyAt || 0) && target) {
      const bch = charOf(bot);
      const want = bch === "medico" ? bot.hp < 130 : bch === "cogumelo" ? (bot.ep || 0) < 80 : true;
      if (want) {
        bot.abilityReadyAt = now + (ABILITY_CD[bch] || 30000); bot.abilityUntil = now + ABILITY_DUR_MS;
        if (bch === "medico") bot.hp = Math.min(MAX_HP, bot.hp + 60);
        if (bch === "cogumelo") bot.ep = Math.min(MAX_EP, (bot.ep || 0) + 100);
        if (bch === "gelador") {
          const a = Math.atan2(target.x - bot.x, target.z - bot.z);
          if (!room.walls) room.walls = new Map();
          const wall = { id:crypto.randomBytes(6).toString("hex"), ownerId:bot.id,
            x:bot.x + Math.sin(a)*1.9, z:bot.z + Math.cos(a)*1.9, ry:a,
            hp:450, expiresAt:now + 40000 };
          room.walls.set(wall.id, wall);
          broadcastEvent(room, { kind:"ice", wall:publicWall(wall, now) });
        }
      } else bot.abilityReadyAt = now + 2000;
    }
    if (healingNow) speed = Math.min(speed, 2.2);
    const mLen = Math.hypot(mx, mz);
    if (mLen > 0.01 && speed > 0) {
      const step = speed * 0.1 * (bot._stepMult || 1); /* tick 100ms (x3 se dormindo longe) */
      const bx0 = bot.x, bz0 = bot.z;
      const moved = botMove(room, bot,
        clamp(bot.x + mx / mLen * step, -MAP_HALF + 4, MAP_HALF - 4),
        clamp(bot.z + mz / mLen * step, -MAP_HALF + 4, MAP_HALF - 4));
      bot.speed = moved ? speed : 0;
      /* progresso na direcao desejada (deslizar de lado no gelo nao
         conta como andar: era por isso que a v22:20 nao disparava) */
      const proj = ((bot.x - bx0) * mx + (bot.z - bz0) * mz) / mLen;
      if (bot.aiUnstuckUntil && now < bot.aiUnstuckUntil) {
        if (proj < step * 0.3) { /* manobra travou no canto: outro lado */
          bot.aiUnstuckBlockMs = (bot.aiUnstuckBlockMs || 0) + 100 * (bot._stepMult || 1);
          if (bot.aiUnstuckBlockMs > 300 && bot.aiUnstuckDir) {
            bot.aiUnstuckBlockMs = 0; bot.aiUnstuckSide = null;
            botStartUnstuck(room, bot, -bot.aiUnstuckDir[1], bot.aiUnstuckDir[0], now);
          }
        } else bot.aiUnstuckBlockMs = 0;
      } else {
        if (proj < step * 0.45) {
          bot.aiStuckMs = (bot.aiStuckMs || 0) + 100 * (bot._stepMult || 1);
          if (bot.aiStuckMs >= 400)
            botStartUnstuck(room, bot, mx / mLen, mz / mLen, now);
        } else bot.aiStuckMs = Math.max(0, (bot.aiStuckMs || 0) - 100);
        if (!bot.aiAnchorMs) {
          bot.aiAnchorX = bot.x; bot.aiAnchorZ = bot.z; bot.aiAnchorMs = 1;
        } else {
          bot.aiAnchorMs += 100 * (bot._stepMult || 1);
          if (bot.aiAnchorMs >= 900) {
            const net = Math.hypot(bot.x - bot.aiAnchorX, bot.z - bot.aiAnchorZ);
            if (net < 1.4 && botBlockedAt(room, bot,
                  bot.x + mx / mLen * 1.6, bot.z + mz / mLen * 1.6))
              botStartUnstuck(room, bot, mx / mLen, mz / mLen, now);
            bot.aiAnchorMs = 0;
          }
        }
      }
    } else bot.speed = 0;
    /* agacha na cobertura/curando/mira longa; senao em pe */
    bot.pose = (healingNow || (bot.aiCoverUntil && now < bot.aiCoverUntil) ||
                (target && bot.weapon === "awm" && bot.aiTargetD > 34) ||
                (bot.aiGoal === "revive" && bot.speed === 0)) ? 1 : 0;

    /* ---- tiro ---- */
    if (!target || healingNow || now < (bot.aiReactAt || 0) ||
        now < (bot.aiShotAt || 0)) continue;
    if (bot.aiGoal === "revive" && bot.aiDownMate &&
        bot.aiDownMate.reviveBy === bot.id) continue; /* levantando nao atira */
    const dNow = Math.hypot(target.x - bot.x, target.z - bot.z);
    if (dNow > wpn.range || target.drop) continue;
    if (!serverLOS(room, bot.x, bot.z, target.x, target.z, poseEyeY(bot), poseTargetY(target))) continue;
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
    if (charOf(bot) === "atirador") hitChance *= ((bot.abilityUntil || 0) > now ? 1.8 : 1.3);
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
  victim.reviveStartAt = 0; victim.reviveDur = 0;
  victim.drop = 0;
  victim.deaths++;
  victim.respawnAt = room.ranked || room.cs ? 0 : now + 4000; // sem respawn
  if (killer && killer.id !== victim.id &&
      teamKeyOf(killer) !== teamKeyOf(victim)) {
    killer.kills++;
    if (head) killer.capas = (killer.capas || 0) + 1;
  }
  if (!room.cs) spawnLootBox(room, victim, now); // CS: sem caixa de loot
  broadcastEvent(room, {
    kind: "death",
    victimId: victim.id, victimName: victim.name,
    killerId: killer ? killer.id : null,
    killerName: killer ? killer.name : null,
    cause: cause || "tiro",
    head: !!head, team: victim.teamId || null,
    cs: room.cs ? { victimTeam:victim.csTeam,
      killerTeam:killer ? killer.csTeam : null,
      round:room.cs.round } : null
  });
  broadcastEvent(room, { kind:"hp", id:victim.id, hp:0, alive:false, downed:false });
  if (room.cs) csOnDeath(room, victim, killer, now);
  else rankedOnDeath(room, victim, now);
}
function damage(room, victim, amount, killer, cause, now, opts) {
  if (!victim.alive || !victim.started) return 0;
  /* Contra Squad: dano so na fase de luta */
  if (room.cs && room.cs.phase !== "fight") return 0;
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
  if (amount > 0 && killer && killer.id !== victim.id) {
    killer.dmgDealt = (killer.dmgDealt || 0) + amount;
    if (room.cs && killer.csTeam !== victim.csTeam) {
      killer.csDmg = (killer.csDmg || 0) + amount;
      if (opts && opts.head && victim.hp - amount <= 0)
        killer.csCapas = (killer.csCapas || 0) + 1;
    }
  }
  if (amount > 0) clearEmote(room, victim, true);
  /* apanhou levantando alguem: o levantamento cancela (estilo FF) */
  if (amount > 0) cancelRevivesBy(room, victim.id, "dano");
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
    const mateStanding = !room.cs && room.ranked && room.ranked.mode === "equipe" &&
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
      const csLive = room.cs && room.cs.state === "playing" && !p.bot;
      const limit = rankedLive ? RANKED_RECONNECT_MS
                    : csLive ? CS_RECONNECT_MS
                    : p.started ? PLAYER_TIMEOUT_MS : LOBBY_TIMEOUT_MS;
      if (now - p.lastSeen > limit) {
        if (rankedLive)
          rankedQuit(room, p, now, "desconectou"); // nao voltou em 60s = quitou
        if (csLive) csQuit(room, p, now, "desconectou");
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
    if (room.cs) tickCs(room, now);
    else tickRankedBots(room, now);
    // respawn (ranqueada nao tem)
    for (const p of room.players.values()) {
      if (!room.ranked && !room.cs && !p.alive && p.respawnAt && now >= p.respawnAt) {
        p.spawnCount++;
        const roomSpawns = mapDefOf(room.mapId).spawns || SPAWNS;
        const spawn = roomSpawns[(p.slot + p.spawnCount * 3) % roomSpawns.length];
        p.x = spawn[0]; p.y = 0; p.z = spawn[1]; p.ry = Math.PI;
        p.hp = MAX_HP; p.ep = 0; p.alive = true; p.respawnAt = 0;
        p.downed = false; p.bleedHp = 0; p.reviveBy = null; p.reviveUntil = 0;
        p.vest = 0; p.helm = 0; p.vestDur = 0; p.helmDur = 0; p.pose = 0; p.drop = 0; p.backpack = 0; p.scope = 0; p.emote = null; p.emoteUntil = 0; // respawn no chao, sem aviao/mochila
        p.weapon = "pistola"; p.inv = cleanInv(null); /* respawn so de pistola */
        if (p.bot) { p.aiBar = [null, null]; p.aiWeapon2 = null; }
        p.armorResetUntil = now + 2000; // ignora nivel velho ainda a caminho
        broadcastEvent(room, { kind: "respawn", id: p.id, name: p.name, x: p.x, z: p.z });
      }
    }
    // dano da zona (igual pra todos, decidido no servidor)
    if (zoneTick && !room.cs) {
      const zone = zoneAt(room, now);
      const dmg = 1.8 + zone.stage * 2.2;
      for (const p of room.players.values()) {
        /* no aviao/caindo de paraquedas: sem dano do gas (so depois
           de pousar). p.y alto = ainda no ar, mesmo se o ds atrasar. */
        if (!p.alive || !p.started || p.drop || (p.y || 0) > 6) continue;
        if (Math.hypot(p.x - zone.x, p.z - zone.z) > zone.r)
          damage(room, p, dmg, null, "zona", now);
      }
    }
    // EP -> HP devagar (jogador e bot do servidor; caido/aviao nao)
    for (const p of room.players.values()) {
      if (!p.alive || !p.started || p.downed || p.drop || (p.y || 0) > 6)
        continue;
      if (room.cs && room.cs.phase !== "fight") continue;
      if (p.hp > 0 && p.hp < MAX_HP && (p.ep || 0) > 0) {
        const amt = Math.min(epHealRate(p) * 0.1, p.ep, MAX_HP - p.hp);
        p.ep -= amt; p.hp += amt;
      }
    }
    if (!room.cs) tickAirdrop(room, now);
    /* lobby/fila ninguem se move: snapshot 2x/s basta (join/leave e
       comeco da partida vao na hora); em partida continua 10x/s */
    room._snapTick = (room._snapTick || 0) + 1;
    const rankedState = room.ranked ? room.ranked.state : "";
    const someonePlaying = rankedState === "playing" ||
      (room.cs && room.cs.state === "playing") ||
      [...room.players.values()].some((pl) => pl.started);
    if (someonePlaying || room._snapTick % 5 === 0 ||
        rankedState !== room._lastRankedState) {
      room._lastRankedState = rankedState;
      broadcast(room, snapshot(room, now));
    }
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
    spawn: [p.x, p.z], maxPlayers: room.cs ? CS_TOTAL : MAX_PLAYERS,
    self: { ds: p.drop || 0, started: !!p.started, alive: !!p.alive },
    zone: room.cs ? null : zoneAt(room, Date.now()),
    plane: room.cs ? null : publicPlane(room),
    serverNow: Date.now(), seed: room.seed,
    map: room.mapId || "ilha", mapName: mapDefOf(room.mapId).name,
    players: [...room.players.values()].map((p) => publicPlayer(p, Date.now())),
    ranked: room.cs ? null : publicRanked(room, Date.now()),
    cs: room.cs ? publicCs(room, Date.now()) : null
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
    mode: party.mode || "ranqueada", closed: !!party.closed,
    chat: (party.chat || []).slice(-30),
    leaderId: party.leaderKey,
    roomCode: party.roomCode || null,
    ranked: room ? publicRanked(room, Date.now()) : null,
    members: [...party.members.values()].map((m) => ({
      key: m.key, accountId: m.accountId, name: m.name, color: m.color,
      roomPlayerId: m.roomPlayerId || null,
      leader: m.key === party.leaderKey,
      online: Date.now() - m.lastSeen < 20000,
      ranked: m.cosmetics && m.cosmetics.ranked ? m.cosmetics.ranked : null,
      character: m.character || "corredor",
      skin: m.cosmetics ? (m.cosmetics.skin || null) : null,
      mic: !!m.mic, speaking: Date.now() < (m.speakingUntil || 0),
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
    cosmetics: cos, character: cleanCharacter(cos && cos.character ? cos.character : body.character),
    lastSeen: Date.now(),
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
    mapId: pickNextMap(null),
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

/* ---------- SEO / Google (Vice) ----------
   Titulo/descricao/OG ficam no <head> do index.html. Aqui o
   servidor entrega robots.txt, sitemap.xml, a foto OG e o
   arquivo de verificacao do Search Console, sem
   precisar de arquivo novo no GitHub. Painel e API fora do Google. */
const SITE_URL = "https://zona-de-fogo-3d.onrender.com";
const OG_IMAGE_PNG = Buffer.from(
  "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", "base64");
const ROBOTS_TXT =
  "User-agent: *\n" +
  "Allow: /\n" +
  "Disallow: /painel\n" +
  "Disallow: /api/\n" +
  "Disallow: /health\n\n" +
  "Sitemap: " + SITE_URL + "/sitemap.xml\n";
function sitemapXml() {
  const day = new Date().toISOString().slice(0, 10);
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    "  <url>\n    <loc>" + SITE_URL + "/</loc>\n" +
    "    <lastmod>" + day + "</lastmod>\n" +
    "    <changefreq>weekly</changefreq>\n" +
    "    <priority>1.0</priority>\n  </url>\n</urlset>\n";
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
  if (req.method === "GET" &&
      (url.pathname === "/painel" || url.pathname === "/painel.html")) {
    if (!painelHtml) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<meta charset=utf-8><p style='font-family:sans-serif'>" +
        "Painel ainda não subiu: falta o arquivo <b>painel.html</b> no GitHub. " +
        "O jogo continua normal em <a href='/'>/</a>.</p>");
    }
    if (req.headers["if-none-match"] === painelEtag) { res.writeHead(304); return res.end(); }
    const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Encoding": gz ? "gzip" : "identity",
      "Content-Length": gz ? painelGz.length : painelHtml.length,
      "Cache-Control": "no-cache",
      "ETag": painelEtag,
      "X-Robots-Tag": "noindex"
    });
    return res.end(gz ? painelGz : painelHtml);
  }
  if ((req.method === "GET" || req.method === "HEAD") &&
      url.pathname === "/googledb25c7a26e28d34a.html") {
    const body = "google-site-verification: googledb25c7a26e28d34a.html";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "public, max-age=86400" });
    return res.end(req.method === "HEAD" ? undefined : body);
  }
  if (req.method === "GET" && url.pathname === "/robots.txt") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=86400" });
    return res.end(ROBOTS_TXT);
  }
  if (req.method === "GET" && url.pathname === "/sitemap.xml") {
    res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600" });
    return res.end(sitemapXml());
  }
  if (req.method === "GET" && url.pathname === "/og-image.png") {
    res.writeHead(200, { "Content-Type": "image/png",
      "Content-Length": OG_IMAGE_PNG.length,
      "Cache-Control": "public, max-age=604800" });
    return res.end(OG_IMAGE_PNG);
  }
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, rooms: rooms.size,
      rankedQueue: [...rooms.values()].filter((r) => r.ranked && r.ranked.state === "queue").length,
      csQueue: [...rooms.values()].filter((r) => r.cs && r.cs.state === "queue").length,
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
        if ((room.ranked && room.ranked.state === "playing" && p.alive && !p.bot) ||
            (room.cs && room.cs.state === "playing" && !p.bot))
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
      const banQ = await banBlock(body);
      if (banQ) return sendJson(res, 403,
        { ok:false, error:"banido", message:banQ.message });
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
      applyCharacter(p, cos, body.character);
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

    if (url.pathname === "/api/cs/queue" ||
        url.pathname === "/api/cs/create" ||
        url.pathname === "/api/cs/join") {
      const banCs = await banBlock(body);
      if (banCs) return sendJson(res, 403,
        { ok:false, error:"banido", message:banCs.message });
      /* CONTRA SQUAD: fila publica (com codigo entra na fila do
         amigo), criar sala privada (lider inicia) ou entrar por
         codigo. Completa com bots equilibrando azul/vermelho. */
      let room = null;
      const wantCode = cleanCode(body.code);
      if (url.pathname === "/api/cs/create") {
        if (rooms.size >= MAX_ROOMS)
          return sendJson(res, 503, { ok:false, error:"servidor_cheio" });
        room = newCsRoom(t, true);
      } else if (wantCode || url.pathname === "/api/cs/join") {
        room = rooms.get(wantCode);
        if (!room || !room.cs)
          return sendJson(res, 404, { ok:false, error:"sala_nao_encontrada" });
        if (room.cs.state === "playing" || room.cs.state === "finished")
          return sendJson(res, 409, { ok:false, error:"partida_comecou" });
        if ([...room.players.values()].filter((x) => !x.bot).length >= CS_TOTAL)
          return sendJson(res, 409, { ok:false, error:"sala_cheia" });
      } else {
        for (const r of rooms.values()) {
          if (!r.cs || r.cs.state !== "queue" || r.cs.privateRoom) continue;
          const humans = [...r.players.values()].filter((x) => !x.bot).length;
          if (humans >= CS_TOTAL) continue;
          if (!room || humans >
              [...room.players.values()].filter((x) => !x.bot).length)
            room = r;
        }
        if (!room) {
          if (rooms.size >= MAX_ROOMS)
            return sendJson(res, 503, { ok:false, error:"servidor_cheio" });
          room = newCsRoom(t, false);
        }
      }
      const p = await csAddHuman(room, body);
      const humansNow = [...room.players.values()]
        .filter((x) => !x.bot).length;
      if (room.cs.state === "queue") {
        if (humansNow >= CS_TOTAL) startCs(room, t);
        else if (humansNow >= 6)
          room.cs.queueEndsAt = Math.min(room.cs.queueEndsAt, t + 3000);
        else if (humansNow >= 4)
          room.cs.queueEndsAt = Math.min(room.cs.queueEndsAt, t + 5000);
      }
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/cs/start") {
      const room = rooms.get(cleanCode(body.code));
      const p = authPlayer(room, body);
      if (!room || !room.cs || !p)
        return sendJson(res, 404, { ok:false, error:"sala_ou_jogador_nao_encontrado" });
      if (room.cs.leaderId !== p.id)
        return sendJson(res, 403, { ok:false, error:"so_lider_inicia" });
      if (room.cs.state === "playing")
        return sendJson(res, 409, { ok:false, error:"partida_comecou" });
      p.lastSeen = t;
      startCs(room, t);
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/create") {
      const banCr = await banBlock(body);
      if (banCr) return sendJson(res, 403,
        { ok:false, error:"banido", message:banCr.message });
      if (rooms.size >= MAX_ROOMS) {
        // cheio de salas vazias esperando? libera a vazia mais antiga
        let oldest = null;
        for (const r of rooms.values())
          if (r.players.size === 0 && (!oldest || (r.emptySince || 0) < (oldest.emptySince || 0))) oldest = r;
        if (oldest) rooms.delete(oldest.code);
        else return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
      }
      const code = randCode();
      const room = { code, createdAt: t, seed: crypto.randomInt(1e9), mapId: pickNextMap(null),
                     players: new Map(),
                     walls: new Map(), marks: new Map(), plane: makePlaneRoute(), emptySince: 0 };
      rooms.set(code, room);
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      applyCharacter(p, cos, body.character);
      room.players.set(p.id, p);
      return sendJson(res, 200, joinResponse(room, p));
    }

    if (url.pathname === "/api/join") {
      const banJn = await banBlock(body);
      if (banJn) return sendJson(res, 403,
        { ok:false, error:"banido", message:banJn.message });
      const code = cleanCode(body.code);
      const room = rooms.get(code);
      if (!room) return sendJson(res, 404, { ok: false, error: "sala_nao_encontrada" });
      if (room.cs) return sendJson(res, 409, { ok: false, error: "sala_contra_squad" });
      if (room.ranked && room.ranked.state !== "queue")
        return sendJson(res, 409, { ok: false, error: "partida_comecou" });
      if (room.players.size >= MAX_PLAYERS) return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      if (room.players.size === 0 && !room.ranked) resetRoomFresh(room, t); // sala estava esperando vazia
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      applyCharacter(p, cos, body.character);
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
      if (!existing) {
        const banRc = await banBlock(body);
        if (banRc) return sendJson(res, 403,
          { ok:false, error:"banido", message:banRc.message });
      }
      if (existing) {
        existing.lastSeen = t;
        existing.disconnectedAt = 0; // voltou a tempo: sem punicao
        room.emptySince = 0;
        return sendJson(res, 200, joinResponse(room, existing, { reconnected: true }));
      }
      if (room.cs && (room.cs.state === "playing" ||
                      room.cs.state === "finished"))
        return sendJson(res, 409, { ok: false, error: "partida_comecou" });
      if (room.cs &&
          [...room.players.values()].filter((x) => !x.bot).length >= CS_TOTAL)
        return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      if (room.ranked && room.ranked.state !== "queue")
        return sendJson(res, 409, { ok: false, error: "partida_comecou" });
      if (room.players.size >= MAX_PLAYERS)
        return sendJson(res, 409, { ok: false, error: "sala_cheia" });
      if (room.players.size === 0 && !room.ranked && !room.cs) resetRoomFresh(room, t);
      if (room.cs) {
        const p = await csAddHuman(room, body);
        return sendJson(res, 200, joinResponse(room, p,
          { reconnected:true, rejoined:true }));
      }
      const p = newPlayer(room, body.name, body.color);
      p.sessionToken = body.sessionToken || null;
      const cos = await shop.cosmeticsForSession(body.sessionToken);
      if (cos) p.cosmetics = cos;
      applyCharacter(p, cos, body.character);
      room.players.set(p.id, p);
      broadcastEvent(room, { kind: "join", id: p.id, name: p.name }, p.id);
      return sendJson(res, 200, joinResponse(room, p, { reconnected: true, rejoined: true }));
    }

    if (url.pathname.startsWith("/api/team/")) {
      if (url.pathname === "/api/team/create") {
        const banTc = await banBlock(body);
        if (banTc) return sendJson(res, 403,
          { ok:false, error:"banido", message:banTc.message });
        if (parties.size >= MAX_ROOMS)
          return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
        const member = await makePartyMember(body);
        const party = { code: partyCode(), leaderKey: member.key,
          members: new Map([[member.key, member]]), state: "lobby",
          mode: "ranqueada", closed: false, chat: [], signals: new Map(),
          roomCode: null, createdAt: t, lastSeen: t };
        parties.set(party.code, party);
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key, memberToken: member.token });
      }
      const party = parties.get(cleanCode(body.code));
      if (!party) return sendJson(res, 404, { ok: false, error: "equipe_nao_encontrada" });
      party.lastSeen = t;
      if (url.pathname === "/api/team/join") {
        const banTj = await banBlock(body);
        if (banTj) return sendJson(res, 403,
          { ok:false, error:"banido", message:banTj.message });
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
        if (party.closed)
          return sendJson(res, 409, { ok: false, error: "equipe_fechada" });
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
        if (!room && party.state !== "lobby") {
          party.state = "lobby"; party.roomCode = null;
          for (const m of party.members.values()) {
            m.roomPlayerId = null; m.roomPlayerToken = null;
          }
        } else if (room && room.ranked && room.ranked.state === "finished") {
          /* partida acabou: equipe volta pro lobby pra jogar outra */
          party.state = "lobby"; party.roomCode = null;
          for (const m of party.members.values()) {
            m.roomPlayerId = null; m.roomPlayerToken = null;
          }
        } else if (room && room.cs && room.cs.state === "finished") {
          party.state = "lobby"; party.roomCode = null;
          for (const m of party.members.values()) {
            m.roomPlayerId = null; m.roomPlayerToken = null;
          }
        } else if (room && room.cs && room.cs.state === "playing")
          party.state = "playing";
        else if (room && room.ranked && room.ranked.state === "playing")
          party.state = "playing";
        let join = null;
        if (room && member.roomPlayerId) {
          const rp = room.players.get(member.roomPlayerId);
          if (rp) join = joinResponse(room, rp, { team: party.code,
            partyMode: party.mode || "ranqueada",
            training: !!room.training });
        }
        const sigs = (party.signals && party.signals.get(member.key)) || [];
        if (party.signals) party.signals.set(member.key, []);
        return sendJson(res, 200, { ok: true, party: publicParty(party),
          memberKey: member.key, join, signals: sigs });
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
      if (url.pathname === "/api/team/mode") {
        if (party.leaderKey !== member.key || party.state !== "lobby")
          return sendJson(res, 403, { ok: false, error: "so_lider" });
        const modes = ["ranqueada","classico","cs","personalizada","treinamento"];
        if (!modes.includes(body.mode))
          return sendJson(res, 400, { ok: false, error: "modo_invalido" });
        party.mode = body.mode;
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/closed") {
        if (party.leaderKey !== member.key)
          return sendJson(res, 403, { ok: false, error: "so_lider" });
        party.closed = !!body.closed;
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/transfer") {
        if (party.leaderKey !== member.key)
          return sendJson(res, 403, { ok: false, error: "so_lider" });
        const target = party.members.get(String(body.targetKey || ""));
        if (!target || target.key === member.key)
          return sendJson(res, 404, { ok: false, error: "membro_nao_encontrado" });
        party.leaderKey = target.key;
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/chat") {
        const text = String(body.text || "").trim().slice(0, 200);
        if (!text) return sendJson(res, 400, { ok: false, error: "vazio" });
        party.chat = party.chat || [];
        party.chat.push({ fromKey: member.key, from: member.name,
          text, at: t });
        if (party.chat.length > 60) party.chat = party.chat.slice(-60);
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/character") {
        member.character = cleanCharacter(body.character);
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/mic") {
        member.mic = !!body.mic;
        if (body.speaking) member.speakingUntil = t + 2500;
        return sendJson(res, 200, { ok: true, party: publicParty(party) });
      }
      if (url.pathname === "/api/team/voice-signal") {
        /* sinalizacao WebRTC (oferta/resposta/ICE) entre membros;
           entregue no proximo /api/team/state do destinatario */
        const toKey = String(body.toKey || "");
        if (!party.members.has(toKey) || toKey === member.key)
          return sendJson(res, 404, { ok: false, error: "membro_nao_encontrado" });
        party.signals = party.signals || new Map();
        const box = party.signals.get(toKey) || [];
        box.push({ fromKey: member.key, data: body.data || null, at: t });
        party.signals.set(toKey, box.slice(-40));
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === "/api/team/start") {
        if (party.leaderKey !== member.key)
          return sendJson(res, 403, { ok: false, error: "so_lider_inicia" });
        if (party.state !== "lobby")
          return sendJson(res, 409, { ok: false, error: "equipe_na_fila" });
        const offline = [...party.members.values()]
          .filter((m) => t - m.lastSeen > 30000);
        if (offline.length)
          return sendJson(res, 409, { ok: false, error: "membro_offline",
            message: offline.map((m) => m.name).join(", ") +
              " tá offline — espera voltar ou expulsa pra iniciar." });
        const partyMode = party.mode || "ranqueada";
        if (partyMode !== "ranqueada") {
          if (rooms.size >= MAX_ROOMS)
            return sendJson(res, 503, { ok: false, error: "servidor_cheio" });
          let room;
          if (partyMode === "cs") {
            room = newCsRoom(t, false); /* fila publica, equipe junta */
          } else {
            const code = randCode();
            room = { code, createdAt: t, seed: crypto.randomInt(1e9),
              mapId: pickNextMap(null), players: new Map(),
              walls: new Map(), marks: new Map(),
              plane: makePlaneRoute(), emptySince: 0,
              training: partyMode === "treinamento",
              custom: partyMode === "personalizada" };
            rooms.set(code, room);
          }
          for (const m of party.members.values()) {
            const pl = newPlayer(room, m.name, m.color);
            pl.sessionToken = m.sessionToken;
            if (m.cosmetics) pl.cosmetics = m.cosmetics;
            applyCharacter(pl, m.cosmetics, m.character);
            pl.teamId = "party-" + party.code;
            if (partyMode === "cs") {
              pl.csTeam = "blue"; pl.teamId = "cs-blue";
              csInitPlayer(pl);
            }
            room.players.set(pl.id, pl);
            m.roomPlayerId = pl.id; m.roomPlayerToken = pl.token;
          }
          if (partyMode === "cs") {
            room.cs.leaderId = member.roomPlayerId;
            const humansNow = [...room.players.values()]
              .filter((x) => !x.bot).length;
            if (humansNow >= CS_TOTAL) startCs(room, t);
            else if (humansNow >= 4)
              room.cs.queueEndsAt = Math.min(room.cs.queueEndsAt, t + 5000);
          }
          if (partyMode === "treinamento") {
            /* alvos parados pra treinar mira: sem patente/recompensa */
            for (let i = 0; i < 6; i++) {
              const alvo = newPlayer(room, "🎯 Alvo " + (i + 1), "#888888");
              alvo.bot = true; alvo.hp = 100; alvo.alive = true;
              alvo.x = (i - 2.5) * 8; alvo.z = -18 - (i % 3) * 10;
              alvo.teamId = "alvos";
              room.players.set(alvo.id, alvo);
            }
          }
          party.state = partyMode === "cs" ? "queue" : "playing";
          party.roomCode = room.code;
          const meP = room.players.get(member.roomPlayerId);
          return sendJson(res, 200, { ok: true, party: publicParty(party),
            memberKey: member.key,
            join: meP ? joinResponse(room, meP, { team: party.code,
              partyMode, training: !!room.training }) : null });
        }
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
          applyCharacter(p, m.cosmetics, m.character);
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
      p.cosmetics = cos || { skin: null, pants: null, gun: null, guns: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null, counterSquad: null };
      applyCharacter(p, cos, body.character);
      if (body.sessionToken) p.sessionToken = body.sessionToken;
      // troca de nome no perfil reflete na sala na hora (snapshot leva o nome)
      if (typeof body.name === "string" && body.name.trim())
        p.name = cleanName(body.name);
      return sendJson(res, 200, { ok: true, cosmetics: p.cosmetics, name: p.name });
    }

    if (url.pathname === "/api/plane-start") {
      if (room.cs) return sendJson(res, 200, { ok:true, plane:null,
        serverNow:t, ds:0, started:room.cs.state === "playing",
        cs:publicCs(room, t) });
      // plane-start = comeco de partida de quem chamou (JOGAR / JOGAR
      // OUTRA): TODA partida comeca no aviao. Rota vencida ou acabando
      // (ultimos 6s) vira rota NOVA com relogio novo — era isso que
      // fazia o JOGAR OUTRA do classico nascer no chao sem ver aviao.
      // Ranqueada em andamento nao troca a rota (bots ja estao nela).
      const rankedPlaying = room.ranked && room.ranked.state === "playing";
      let route = room.plane;
      let elapsed = route && route.startAt ? (t - route.startAt) / 1000 : -999;
      if (!rankedPlaying && (!route || !route.startAt ||
          elapsed >= Math.max(0, route.dur - 6))) {
        room.plane = makePlaneRoute();
        room.plane.startAt = t + PLANE_DELAY_MS;
        route = room.plane;
        elapsed = (t - route.startAt) / 1000;
      }
      const flying = elapsed < route.dur - 0.2;
      if (flying) {
        /* comecou a partida: dentro do aviao, sempre */
        p.drop = 1; p.y = PLANE_Y - 1.2; p.grounded = false;
        p._landedOnce = false;
        const pp = planePosAt(route, Math.max(0, elapsed / route.dur));
        p.x = pp.x; p.z = pp.z;
      } else if (p.drop === 1) p.drop = 0;
      return sendJson(res, 200, { ok: true, plane: publicPlane(room),
        serverNow: t, ds: p.drop || 0, started: !!p.started });
    }

    if (url.pathname === "/api/state") {
      if (t - p.lastStateAt < 45) return sendJson(res, 200, { ok: true, throttled: true });
      const s = body.s || {};
      /* rede fraca: POST velho chegando depois do novo e ignorado
         (sem isso o jogador "voltava pra tras" pros outros) */
      const seq = Number(s.q) || 0;
      if (seq && seq <= (p.lastSeq || 0))
        return sendJson(res, 200, { ok: true, stale: true });
      if (seq) p.lastSeq = seq;
      p.lastStateAt = t;
      if (room.cs) {
        /* Contra Squad: servidor prende na arena/barreira e ignora
           equipamento/moedas vindos do cliente (compra e dele). */
        p.drop = 0;
        if (p.alive && room.cs.state === "playing") {
          p.x = clamp(s.x, -CS_BOUNDS.x + 0.6, CS_BOUNDS.x - 0.6);
          p.z = clamp(s.z, -CS_BOUNDS.z + 0.6, CS_BOUNDS.z - 0.6);
          if (room.cs.phase !== "fight") {
            if (p.csTeam === "blue") p.x = Math.min(p.x, -1.2);
            if (p.csTeam === "red") p.x = Math.max(p.x, 1.2);
          }
          p.y = clamp(s.y, 0, 3);
          p.ry = clamp(s.ry, -Math.PI * 2, Math.PI * 2);
        }
        const owned = [...(((p.csEquip || {}).bar) || []),
                       "pistola", "maos"];
        if (WEAPONS.includes(s.w) && owned.includes(s.w)) p.weapon = s.w;
        p.scope = 0; p.backpack = 0;
        p.speed = clamp(s.sp, 0,
          charOf(p) === "corredor"
            ? ((p.abilityUntil || 0) > Date.now() ? 17.5 : 12.2) : 11);
        p.pose = p.alive ? cleanPose(s.ps) : 0;
        p.grounded = !!s.g;
        p.firing = !!s.f && room.cs.phase === "fight";
        if (p.emote && (p.speed > 1.2 || p.firing || p.pose !== 0 ||
                        !p.grounded))
          clearEmote(room, p, true);
        p.started = room.cs.state === "playing";
        return sendJson(res, 200, { ok:true });
      }
      p.drop = p.alive ? cleanDrop(s.ds) : 0;
      if (p.drop === 1) {
        const rt = room.plane;
        const flying = rt && rt.startAt &&
          ((t - rt.startAt) / 1000 < rt.dur ||
           (room.ranked && room.ranked.state === "playing" &&
            !p._landedOnce));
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
      if (p.alive && s.inv) p.inv = cleanInv(s.inv);
      /* servidor valida slot: so arma que ele carrega (2 longas +
         pistola + bastao/punho); arma inventada nao entra */
      if (WEAPONS.includes(s.w)) {
        const carried = [...((p.inv && p.inv.weapons) || []),
                         "pistola", "maos",
                         ...(p.inv && p.inv.hasBat ? ["bastao"] : [])];
        if (carried.includes(s.w)) p.weapon = s.w;
      }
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
            /* durabilidade do item pego (chao vem inteiro; caixa do
               morto/drop vem com a durabilidade que tinha) */
            const claimedNew = clamp(durRaw, 0, armorMaxDur(kind, lv));
            p[durKey] = lv > 0 && claimedNew > 0 ? claimedNew
                        : armorMaxDur(kind, lv);
          } else if (lv > 0) {
            const claimed = clamp(durRaw, 0, armorMaxDur(kind, lv));
            /* mesmo nivel: trocou por um com durabilidade maior; so
               aceita se o atual ja estava gasto (<50%) — encher na mao
               com colete quase novo o servidor recusa */
            if (claimed > (p[durKey] || 0) &&
                (p[durKey] || 0) < armorMaxDur(kind, lv) * 0.5)
              p[durKey] = claimed;
          }
        }
        p.backpack = cleanArmorLevel(s.bp);
        if (p.backpack > 3) p.backpack = 3;
      }
      /* anti-hack velocidade: salto de posicao impossivel a pe
         (limite folgado pra nao pegar lag; so alerta) */
      if (p.alive && !p.drop && p.started && p._ahPos) {
        const dtS = Math.max(0.05, (t - p._ahPos.at) / 1000);
        const jump = Math.hypot(p.x - p._ahPos.x, p.z - p._ahPos.z);
        if (jump > 30 && jump > 12 + dtS * 24)
          ahSignal(room, p, "velocidade",
            "Saltou " + Math.round(jump) + "m em " +
            dtS.toFixed(1) + "s a pe");
      }
      if (p.alive && !p.drop) p._ahPos = { x:p.x, z:p.z, at:t };
      else p._ahPos = null;
      p.speed = p.downed ? Math.min(1.6, clamp(s.sp, 0, 40))
        : clamp(s.sp, 0, charOf(p) === "corredor" ? ((p.abilityUntil || 0) > Date.now() ? 17.5 : 12.2) : 11); /* v13:21 sprint 10,4; corredor +12%; habilidade x1,45 */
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
      if (room.cs && room.cs.state === "playing" && !p.bot)
        quitInfo = csQuit(room, p, t, "saiu"); // quitou = -30 na patente CS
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

      if (room.cs && ev.kind === "mark")
        return sendJson(res, 200, { ok:true, ignored:true });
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

      /* LIKE telando/resultado: morto pode dar; 1 por jogador por
         partida, servidor valida. Conta salva via loja; bot/guest
         conta na sala e quem recebe ve subindo na tela. */
      if (ev.kind === "like") {
        const target = room.players.get(String(ev.target || ""));
        if (!target || target.id === p.id || !p.started)
          return sendJson(res, 200, { ok: true, ignored: true });
        if (t - (p.lastLikeAt || 0) < 350)
          return sendJson(res, 200, { ok: true, throttled: true });
        p.lastLikeAt = t;
        if (!p.likedTargets) p.likedTargets = {};
        const matchKey = room.cs && room.cs.matchId ? room.cs.matchId
          : room.ranked && room.ranked.matchId
          ? room.ranked.matchId : ("sala-" + room.code + "-" + room.createdAt);
        if (p.likedTargets[target.id])
          return sendJson(res, 200, { ok: true, already: true,
            likes: target.cosmetics && target.cosmetics.likes != null
              ? target.cosmetics.likes : (target.likes || 0) });
        let likes = null, already = false;
        const targetAcc = target.cosmetics && target.cosmetics.accountId;
        if (p.sessionToken && targetAcc) {
          const r = await shop.applyMatchLike(p.sessionToken, targetAcc, matchKey);
          if (r && r.ok) { likes = r.likes; already = !!r.already; }
        }
        if (likes == null) {
          target.likes = (target.likes || 0) + 1;
          likes = target.likes;
        } else {
          target.likes = likes;
          if (target.cosmetics) target.cosmetics.likes = likes;
        }
        p.likedTargets[target.id] = 1;
        broadcastEvent(room, { kind: "like", fromId: p.id, fromName: p.name,
                               targetId: target.id, likes });
        return sendJson(res, 200, { ok: true, already, likes });
      }

      if (ev.kind === "cs_buy") {
        if (!room.cs) return sendJson(res, 200, { ok:false, error:"sem_cs" });
        const r = csBuyApply(room, p, String(ev.item || ""));
        if (r.ok) broadcast(room, snapshot(room, t));
        return sendJson(res, 200, r);
      }
      if (ev.kind === "cs_ready") {
        if (!room.cs || room.cs.phase !== "buy")
          return sendJson(res, 200, { ok:true, ignored:true });
        p.csReady = true;
        broadcast(room, snapshot(room, t));
        return sendJson(res, 200, { ok:true, ready:true });
      }

      if (!p.alive || !p.started) return sendJson(res, 200, { ok: true, ignored: true });
      /* Contra Squad: combate/item so na luta; sem revive/loot/cogumelo */
      if (room.cs && (room.cs.phase !== "fight" ||
          ["revive","loot_take","mushroom"].includes(ev.kind)))
        return sendJson(res, 200, { ok:true, ignored:true, csPhase:room.cs.phase });

      if (ev.kind === "revive") {
        const target = room.players.get(String(ev.target || ""));
        if (p.downed || !target || !target.alive || !target.downed ||
            teamKeyOf(target) !== teamKeyOf(p) ||
            Math.hypot(target.x - p.x, target.z - p.z) > REVIVE_RANGE)
          return sendJson(res, 200, { ok: true, ignored: true });
        if (!target.reviveBy) startRevive(room, target, p, t, REVIVE_MS);
        else if (target.reviveBy !== p.id)
          return sendJson(res, 200, { ok: true, ignored: true, reviving: true });
        return sendJson(res, 200, { ok: true, reviveUntil: target.reviveUntil,
                                    dur: target.reviveDur || REVIVE_MS,
                                    serverNow: t });
      }
      /* atirar/bater/granada/kit/gelo/habilidade/cogumelo/loot cancela
         o levantamento em andamento (estilo FF) */
      if (["shot","melee","boom","heal","iceplace","icehit","hit",
           "ability","mushroom","loot_take"].includes(ev.kind))
        cancelRevivesBy(room, p.id, "acao");
      if (p.downed && ["shot","melee","boom","heal","iceplace","hit","ability"]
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
        /* bastao so com bastao equipado/carregado; resto e soco */
        const punch = p.weapon !== "bastao" ||
                      !(p.inv && p.inv.hasBat);
        const dist = Math.hypot(target.x - p.x, target.z - p.z);
        if (dist > (punch ? PUNCH_RANGE : MELEE_RANGE))
          return sendJson(res, 200, { ok: true, ignored: true });
        if (!serverLOS(room, p.x, p.z, target.x, target.z, poseEyeY(p), poseTargetY(target)))
          return sendJson(res, 200, { ok: true, dmg: 0, blocked: true,
            targetHp: Math.max(0, Math.ceil(target.downed ? target.bleedHp : target.hp)) });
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
        /* troca recem-feita pode chegar antes do estado: aceita so
           arma que esta nos slots (2 longas + pistola) */
        if (WEAPONS.includes(ev.weapon) && ev.weapon !== "bastao" &&
            ev.weapon !== "maos" &&
            [...((p.inv && p.inv.weapons) || []), "pistola"].includes(ev.weapon))
          p.weapon = ev.weapon;
        const shotWeapon = p.weapon;
        if (t - p.lastShotAt < shotMinIntervalMs(p, shotWeapon)) {
          ahSignal(room, p, "cadencia",
            "Tentou atirar mais rapido que a cadencia da arma");
          return sendJson(res, 200, { ok: true, throttled: true });
        }
        p.lastShotAt = t;
        const pts = Array.isArray(ev.to) ? ev.to.slice(0, 6) : [];
        broadcastEvent(room, {
          kind: "shot", id: p.id, weapon: p.weapon,
          // skin da arma vem da conta (cosmetics do servidor), nunca do
          // cliente: os outros veem o rastro da bala na cor da skin
          gun: gunSkinFor(p, p.weapon),
          from: [clamp(ev.from && ev.from[0], -MAP_HALF, MAP_HALF), clamp(ev.from && ev.from[1], 0, 30), clamp(ev.from && ev.from[2], -MAP_HALF, MAP_HALF)],
          to: pts.map((q) => [clamp(q && q[0], -MAP_HALF - 60, MAP_HALF + 60), clamp(q && q[1], 0, 40), clamp(q && q[2], -MAP_HALF - 60, MAP_HALF + 60)])
        }, p.id);
        return sendJson(res, 200, { ok: true });
      }

      if (ev.kind === "hit") {
        if (WEAPONS.includes(ev.weapon) && ev.weapon !== "bastao" &&
            ev.weapon !== "maos" &&
            [...((p.inv && p.inv.weapons) || []), "pistola"].includes(ev.weapon))
          p.weapon = ev.weapon;
        if (p.weapon === "maos" || p.weapon === "bastao")
          return sendJson(res, 200, { ok: true, ignored: true });
        const target = room.players.get(String(ev.target || ""));
        if (!target || target.id === p.id || !target.alive || !target.started || target.drop)
          return sendJson(res, 200, { ok: true, ignored: true });
        const dist = Math.hypot(target.x - p.x, target.z - p.z);
        if (dist > (WEAPON_MAX_RANGE[p.weapon] || 245)) {
          ahSignal(room, p, "alcance-impossivel",
            "Acertou tiro a " + Math.round(dist) + "m com " +
            p.weapon + " (alcance maximo " +
            (WEAPON_MAX_RANGE[p.weapon] || 245) + "m)");
          return sendJson(res, 200, { ok: true, ignored: true });
        }
        /* parede/telhado/muro/caixa/gelo bloqueiam: sem LOS, sem dano */
        if (!serverLOS(room, p.x, p.z, target.x, target.z, poseEyeY(p),
                       ev.head ? (target.y || 0) + 1.62 : poseTargetY(target))) {
          ahSignal(room, p, "wallhack",
            "Tiro acertando atraves de parede/telhado/gelo " +
            "(sem linha de visao no servidor)");
          return sendJson(res, 200, { ok: true, dmg: 0, blocked: true,
            targetHp: Math.max(0, Math.ceil(target.downed ? target.bleedHp : target.hp)) });
        }
        p.hitWindow = p.hitWindow.filter((ts) => t - ts < 1000);
        if (p.hitWindow.length >= 30) // Uzi/MP40 rajada + bagos da escopeta
          return sendJson(res, 200, { ok: true, throttled: true });
        p.hitWindow.push(t);
        const maxDmg = (WEAPON_MAX_DMG[p.weapon] || 88) *
          (1 + 0.05 * (gunAttrsFor(p, p.weapon).dano || 0));
        if (Number(ev.dmg) > maxDmg * 1.2)
          ahSignal(room, p, "dano-impossivel",
            "Mandou dano " + Math.round(Number(ev.dmg)) + " com " +
            p.weapon + " (teto da arma " + Math.round(maxDmg) + ")");
        const dmg = clamp(ev.dmg, 1, maxDmg);
        const applied = damage(room, target, dmg, p, ev.head ? "cabeca" : "tiro", t,
                               { head: !!ev.head });
        broadcastEvent(room, { kind: "hit", id: p.id, target: target.id, dmg: Math.round(applied), head: !!ev.head }, p.id);
        return sendJson(res, 200, { ok: true, dmg: Math.round(applied),
          head: !!ev.head, killed: !target.alive, downed: !!target.downed,
          targetHp: Math.max(0, Math.ceil(target.downed ? target.bleedHp : target.hp)) });
      }

      if (ev.kind === "iceplace") {
        // gelo instantaneo: sem trava de tempo, so o teto de paredes
        const wx = room.cs ? clamp(ev.x, -CS_BOUNDS.x + 1, CS_BOUNDS.x - 1)
                           : clamp(ev.x, -MAP_HALF + 2, MAP_HALF - 2);
        const wz = room.cs ? clamp(ev.z, -CS_BOUNDS.z + 1, CS_BOUNDS.z - 1)
                           : clamp(ev.z, -MAP_HALF + 2, MAP_HALF - 2);
        if (Math.hypot(wx - p.x, wz - p.z) > 4.5)
          return sendJson(res, 200, { ok: false, error: "gelo_longe" });
        if (!room.walls) room.walls = new Map();
        const gelador = charOf(p) === "gelador";
        const mine = [...room.walls.values()].filter((w) => w.ownerId === p.id).length;
        if (mine >= (gelador ? 8 : ICE_MAX_PER_PLAYER) || room.walls.size >= ICE_MAX_ROOM)
          return sendJson(res, 200, { ok: false, error: "gelo_limite" });
        if (room.cs) {
          const freeIce = gelador && (p.abilityUntil || 0) > t;
          if (!freeIce) {
            if (!p.csEquip || p.csEquip.ice <= 0)
              return sendJson(res, 200, { ok:false, error:"sem_gelo" });
            p.csEquip.ice--; csSyncInv(p);
          }
        }
        p.lastIceAt = t;
        const wall = { id: crypto.randomBytes(6).toString("hex"), ownerId: p.id,
          x: wx, z: wz, ry: clamp(ev.ry, -Math.PI * 2, Math.PI * 2),
          hp: gelador ? 450 : ICE_HP,
          expiresAt: t + (gelador ? 40000 : ICE_TTL_MS) };
        room.walls.set(wall.id, wall);
        // gelo instantaneo na ranqueada: avisa todo mundo NA HORA,
        // sem esperar o proximo snapshot
        broadcastEvent(room, { kind: "icewall", wall: publicWall(wall, t) }, p.id);
        return sendJson(res, 200, { ok: true, wall: publicWall(wall, t) });
      }

      if (ev.kind === "icehit") {
        const wall = room.walls && room.walls.get(String(ev.wallId || ""));
        if (!wall) return sendJson(res, 200, { ok: true, ignored: true });
        if (Math.hypot(wall.x - p.x, wall.z - p.z) > 245)
          return sendJson(res, 200, { ok: true, ignored: true });
        if (!serverLOS(room, p.x, p.z, wall.x, wall.z, poseEyeY(p), 1.1,
                       { ignoreWallId: wall.id }))
          return sendJson(res, 200, { ok: true, dmg: 0, blocked: true,
            wallHp: Math.max(0, Math.ceil(wall.hp)) });
        damageWall(room, wall, clamp(ev.dmg, 1, 200));
        return sendJson(res, 200, { ok: true, wallHp: Math.max(0, Math.ceil(wall.hp)) });
      }

      if (ev.kind === "boom") {
        if (t - p.lastBoomAt < 600) return sendJson(res, 200, { ok: true, throttled: true });
        if (room.cs) {
          if (!p.csEquip || p.csEquip.grenades <= 0)
            return sendJson(res, 200, { ok:false, error:"sem_granada" });
          p.csEquip.grenades--; csSyncInv(p);
        }
        p.lastBoomAt = t;
        const bx = room.cs ? clamp(ev.x, -CS_BOUNDS.x, CS_BOUNDS.x) : clamp(ev.x, -MAP_HALF, MAP_HALF),
              by = clamp(ev.y, 0, 30),
              bz = room.cs ? clamp(ev.z, -CS_BOUNDS.z, CS_BOUNDS.z) : clamp(ev.z, -MAP_HALF, MAP_HALF);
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
          /* parede/telhado/muro/caixa/gelo protege da explosao,
             mesmo colado do outro lado (sem bypass de distancia) */
          if (!serverLOS(room, bx, bz, other.x, other.z,
                         Math.max(0.4, by + 0.4), poseTargetY(other),
                         { strictIce:true, walls:wallsBefore }))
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

      if (ev.kind === "ability") {
        const ch = charOf(p), cd = ABILITY_CD[ch] || 30000;
        if (!p.alive || p.downed) return sendJson(res, 200, { ok:false, error:"morto" });
        if (t < (p.abilityReadyAt || 0))
          return sendJson(res, 200, { ok:false, error:"cooldown", readyIn:(p.abilityReadyAt - t) });
        p.abilityReadyAt = t + cd; p.abilityUntil = t + ABILITY_DUR_MS;
        let wall = null;
        if (ch === "medico") p.hp = Math.min(MAX_HP, p.hp + 60);
        if (ch === "cogumelo") p.ep = Math.min(MAX_EP, (p.ep || 0) + 100);
        if (ch === "gelador") {
          if (!room.walls) room.walls = new Map();
          wall = { id:crypto.randomBytes(6).toString("hex"), ownerId:p.id,
            x:room.cs ? clamp(+ev.x || p.x, -CS_BOUNDS.x+1, CS_BOUNDS.x-1)
                      : clamp(+ev.x || p.x, -MAP_HALF+2, MAP_HALF-2),
            z:room.cs ? clamp(+ev.z || p.z, -CS_BOUNDS.z+1, CS_BOUNDS.z-1)
                      : clamp(+ev.z || p.z, -MAP_HALF+2, MAP_HALF-2),
            ry:+ev.ry || 0,
            hp:450, expiresAt:t + 40000 };
          room.walls.set(wall.id, wall);
          wall = publicWall(wall, t);
          broadcastEvent(room, { kind:"ice", wall:wall }, p.id);
        }
        broadcastEvent(room, { kind:"ability", id:p.id, character:ch }, p.id);
        if (ch === "medico") broadcastEvent(room, { kind:"hp", id:p.id, hp:Math.ceil(p.hp), alive:true, downed:false });
        return sendJson(res, 200, { ok:true, character:ch, readyIn:cd,
          hp:Math.ceil(p.hp), ep:Math.ceil(p.ep || 0), wall });
      }

      if (ev.kind === "mushroom") {
        if (t - (p.lastMushroomAt || 0) < 700)
          return sendJson(res, 200, { ok: true, throttled: true });
        p.lastMushroomAt = t;
        if (p.alive && !p.downed && !p.drop)
          p.ep = Math.min(MAX_EP, (p.ep || 0) + epGain(p));
        return sendJson(res, 200, { ok: true, ep: Math.ceil(p.ep || 0) });
      }

      if (ev.kind === "heal") {
        if (t - p.lastHealAt < 1000) return sendJson(res, 200, { ok: true, throttled: true });
        if (room.cs) {
          if (!p.csEquip || p.csEquip.kits <= 0)
            return sendJson(res, 200, { ok:false, error:"sem_kit" });
          p.csEquip.kits--; csSyncInv(p);
        }
        p.lastHealAt = t;
        p.hp = Math.min(MAX_HP, p.hp + (charOf(p) === "medico" ? 130 : 100));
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
