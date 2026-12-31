"use strict";
/* Zona de Fogo 3D — LOJA / DIAMANTES E OURO (contas, pedidos Pix, painel do dono)
   Persistencia: Upstash Redis (REST/HTTPS) com documento JSON versionado +
   CAS via Lua (atomico). Sem banco configurado = loja em manutencao,
   nenhum pedido e aceito. Adaptador de arquivo SO para teste local
   (variavel LOJA_DB_FILE). Nenhuma senha/chave real neste arquivo. */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DB_KEY = "zf3d:loja:v1";
const ORDER_TTL_MS = 30 * 60 * 1000;
const RENAME_COST_GOLD = 5000; // trocar de nome custa 5.000 de OURO (ganho jogando)
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const OWNER_SESSION_TTL_MS = 12 * 3600 * 1000;
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/* Personagens com habilidade (v10:20): 1 habilidade por personagem,
   gratis pra trocar, salvo na conta. Servidor valida o id. */
const CHARACTERS = ["corredor", "medico", "gelador", "atirador", "cogumelo", "cacador"];
function cleanCharacter(v) {
  return CHARACTERS.includes(String(v || "")) ? String(v) : "corredor";
}
/* Preco em OURO (ganho jogando, nunca diamante). Corredor = gratis
   inicial de todo mundo; os outros o dono edita no painel. */
const CHARACTER_GOLD_PRICES_DEFAULT = { corredor: 0, medico: 1500,
  gelador: 1500, atirador: 2000, cogumelo: 1200, cacador: 2000 };
function characterGoldPrices(cfg) {
  const out = Object.assign({}, CHARACTER_GOLD_PRICES_DEFAULT);
  const saved = cfg && cfg.characterGoldPrices;
  if (saved && typeof saved === "object")
    for (const id of CHARACTERS) {
      const v = Math.round(Number(saved[id]));
      if (Number.isFinite(v) && v >= 0 && v <= 1000000) out[id] = v;
    }
  out.corredor = 0; // o inicial e sempre gratis
  return out;
}
/* Preco em DIAMANTE (opcao do jogador: compra com ouro OU diamante,
   servidor debita so a moeda escolhida). Editavel no painel do dono. */
const CHARACTER_DIAMOND_PRICES_DEFAULT = { corredor: 0, medico: 499,
  gelador: 499, atirador: 699, cogumelo: 399, cacador: 699 };
function characterDiamondPrices(cfg) {
  const out = Object.assign({}, CHARACTER_DIAMOND_PRICES_DEFAULT);
  const saved = cfg && cfg.characterDiamondPrices;
  if (saved && typeof saved === "object")
    for (const id of CHARACTERS) {
      const v = Math.round(Number(saved[id]));
      if (Number.isFinite(v) && v >= 0 && v <= 1000000) out[id] = v;
    }
  out.corredor = 0;
  return out;
}
/* Pacotes de OURO comprados com DIAMANTE (dono edita no painel).
   So diamante -> ouro; NUNCA ouro -> diamante. */
const GOLD_PACKAGES_DEFAULT = [
  { id: "g1000", gold: 1000, diamonds: 99 },
  { id: "g3000", gold: 3000, diamonds: 249 },
  { id: "g7000", gold: 7000, diamonds: 499 },
  { id: "g15000", gold: 15000, diamonds: 999 }
];
function cleanGoldPackages(raw) {
  const arr = Array.isArray(raw) ? raw : (raw && raw.goldPackages);
  if (!Array.isArray(arr) || !arr.length) return GOLD_PACKAGES_DEFAULT.map((x)=>({...x}));
  const out = [];
  for (const p of arr.slice(0,8)) {
    const gold = Math.round(Number(p && p.gold));
    const diamonds = Math.round(Number(p && p.diamonds));
    if (gold>=1 && gold<=1000000 && diamonds>=1 && diamonds<=1000000)
      out.push({ id:"g"+(out.length+1)+"_"+gold, gold, diamonds });
  }
  return out.length ? out : GOLD_PACKAGES_DEFAULT.map((x)=>({...x}));
}
function ownedCharacters(p) {
  const owned = Array.isArray(p && p.characters)
    ? p.characters.filter((id) => CHARACTERS.includes(id)) : [];
  if (!owned.includes("corredor")) owned.unshift("corredor");
  const cur = cleanCharacter(p && p.character);
  if (p && p.character && !owned.includes(cur)) owned.push(cur);
  return owned;
}

const ITEMS = [
  { id: "skin_ouro",  slot: "skin",  name: "Personagem Dourado", icon: "👑", price: 300,  color: 0xffc400, desc: "Roupa dourada brilhante" },
  { id: "skin_neon",  slot: "skin",  name: "Personagem Neon Roxo", icon: "💜", price: 500, color: 0xb45cff, desc: "Roupa roxa neon" },
  { id: "skin_gelo",  slot: "skin",  name: "Personagem Gelo", icon: "🧊", price: 500,  color: 0x35c4ff, desc: "Roupa azul gelo" },
  { id: "skin_caveira", slot: "skin", name: "Caveira Azul", icon: "💀", price: 800, color: 0x2b4a73, desc: "Máscara de caveira, jaqueta azul e tênis branco" },
  /* 4 skins novas com foto (v23:30): preco em diamantes, editavel no
     painel do dono; banco antigo ganha os precos no merge automatico
     (ensureCatalogDefaults), sem apagar preco ja editado. */
  { id: "skin_dragao_fogo", slot: "skin", name: "🐉 Dragão de Fogo", icon: "🐉", price: 1500, color: 0x2a0d08, rarity: "lendaria", desc: "Armadura preta com lava vermelha brilhante, máscara de dragão com chifres e capa rasgada" },
  { id: "skin_caveira_neon", slot: "skin", name: "💀 Caveira Neon", icon: "💀", price: 999, color: 0x14101f, rarity: "epica", desc: "Moletom preto com capuz, máscara de caveira e brilho neon roxo e azul" },
  { id: "skin_samurai_gelo", slot: "skin", name: "❄️ Samurai de Gelo", icon: "❄️", price: 1200, color: 0xd9f2ff, rarity: "lendaria", desc: "Armadura samurai branca e azul gelo cristalina, máscara oni e katana de gelo nas costas" },
  { id: "skin_rei_galaxia", slot: "skin", name: "👑 Rei Galáxia Dourado", icon: "👑", price: 2000, color: 0x1a1030, rarity: "mitica", desc: "Preto e dourado com galáxia roxa brilhante, coroa dourada, óculos roxos e capa longa" },
  /* 4 skins novas da foto do passe (v00:10): so roupa, sem arma na
     foto/card (maos vazias, recorte transparente), preco editavel */
  { id: "skin_pirata_espacial", slot: "skin", name: "🏴‍☠️ Pirata Espacial", icon: "🏴‍☠️", price: 1200, color: 0x123a8a, rarity: "lendaria", desc: "Casaco azul galáxia com estrelas, chapéu de pirata, óculos na testa, gema azul e detalhes dourados" },
  { id: "skin_ninja_robo", slot: "skin", name: "🥷 Ninja Robô", icon: "🥷", price: 999, color: 0x101410, rarity: "epica", desc: "Armadura robô preta com capuz, máscara de olhos verdes e neon verde brilhante" },
  { id: "skin_cacadora_deserto", slot: "skin", name: "🏜️ Caçadora do Deserto", icon: "🏜️", price: 999, color: 0xc65a1e, rarity: "epica", desc: "Lenço laranja, óculos de areia, roupa marrom de couro, cinto de bolsas e joelheiras" },
  { id: "skin_vampiro", slot: "skin", name: "🧛 Vampiro", icon: "🧛", price: 1500, color: 0x1a0a14, rarity: "lendaria", desc: "Casaco preto bordado de rosa, gola alta, capa magenta, colete brocado e gema rosa" },
  /* CONJUNTO DO MESTRE: recompensa da ranqueada, SEM preco e SEM venda
     (nem diamante, nem ouro, nem pelo painel). Desbloqueia pra sempre
     ao pegar Mestre (3600+ / contador Mestre xN); quem ja pegou antes
     tambem desbloqueia. Camisa e calca sao slots separados pra vestir
     o conjunto junto. */
  { id: "skin_camisa_mestre", slot: "skin", name: "👑 Camisa do Mestre", icon: "👑", price: 0, color: 0x160a2e, rarity: "mitica", masterOnly: true, desc: "Jaqueta preta, dourada e roxo galáxia, gola alta, zíper dourado, coroa no peito e MESTRE escrito" },
  { id: "calca_mestre", slot: "pants", name: "👑 Calça do Mestre", icon: "👑", price: 0, color: 0x160a2e, rarity: "mitica", masterOnly: true, desc: "Calça preta, dourada e roxo galáxia, bolso cargo, corrente dourada e chamas douradas na barra" },
  /* Skins de arma com desenho + brilho + bala na cor da skin (so visual).
     Quem ja comprou Dourada/Neon mantem: elas tambem ganharam desenho,
     brilho e bala colorida. Preco em diamantes, editavel no painel. */
  /* SO as 4 skins do Rifle Rapido (pedido do Vice): as outras skins
     de arma sairam do cofre/loja; quem tinha equipada em outra arma
     volta pra arma normal (normalizeEquipped limpa, saldo intacto).
     Roupas/titulos/animacoes continuam. Skin criada no painel fica.
     4 skins de arma das fotos dos personagens (v00:20), COM atributo
     estilo Free Fire: attrs generico {velocidade:+2} = cadencia +10%.
     Preco editavel no painel; banco antigo ganha no merge automatico. */
  { id: "arma_dragao_fogo", slot: "gun", weapon: "rifle", name: "🐉 Fuzil Dragão de Fogo", icon: "🐉", price: 1500, color: 0xff3b12, rarity: "lendaria", attrs: { velocidade: 2 }, desc: "Preto com lava vermelha brilhante · bala laranja fogo · ⚡ Velocidade +2" },
  { id: "arma_caveira_neon", slot: "gun", weapon: "rifle", name: "💀 Fuzil Caveira Neon", icon: "💀", price: 1200, color: 0x9b30ff, rarity: "epica", attrs: { velocidade: 2 }, desc: "Preto com caveira e neon roxo · bala roxa neon · ⚡ Velocidade +2" },
  { id: "arma_samurai_gelo", slot: "gun", weapon: "rifle", name: "❄️ Fuzil Samurai de Gelo", icon: "❄️", price: 1300, color: 0x7fdcff, rarity: "lendaria", attrs: { velocidade: 2 }, desc: "Gelo azul cristalino · bala azul gelo · ⚡ Velocidade +2" },
  { id: "arma_rei_galaxia", slot: "gun", weapon: "rifle", name: "👑 Fuzil Rei Galáxia", icon: "👑", price: 2000, color: 0xffc400, rarity: "mitica", attrs: { velocidade: 2 }, desc: "Preto, dourado e galáxia roxa · bala roxa dourada · ⚡ Velocidade +2" },
  /* 4 skins de UMP da foto (v00:10): SO na UMP, sem atributo
     (atributo continua so nas 4 do Rifle Rapido), preco editavel */
  { id: "ump_pirata_espacial", slot: "gun", weapon: "ump", name: "🏴‍☠️ UMP Pirata Espacial", icon: "🏴‍☠️", price: 1200, color: 0x1746b8, rarity: "lendaria", design: "pirataump", glow: 0x35c4ff, bullet: 0x35c4ff, desc: "Azul galáxia com caveira de pirata, âncora e ouro · bala azul espacial" },
  { id: "ump_ninja_robo", slot: "gun", weapon: "ump", name: "🥷 UMP Ninja Robô", icon: "🥷", price: 999, color: 0x39ff14, rarity: "epica", design: "ninjaump", glow: 0x39ff14, bullet: 0x39ff14, desc: "Preta robô com máscara de olhos verdes, shuriken e neon verde · bala verde neon" },
  { id: "ump_cacadora_deserto", slot: "gun", weapon: "ump", name: "🏜️ UMP Caçadora do Deserto", icon: "🏜️", price: 999, color: 0xe06a1e, rarity: "epica", design: "desertoump", glow: 0xff8a1e, bullet: 0xff8a1e, desc: "Laranja areia com corda, lobo e bússola do deserto · bala laranja areia" },
  { id: "ump_vampiro", slot: "gun", weapon: "ump", name: "🧛 UMP Vampiro", icon: "🧛", price: 1500, color: 0xff2e88, rarity: "lendaria", design: "vampiroump", glow: 0xff2e88, bullet: 0xff2e88, desc: "Preta com morcego rosa, espinhos e gema rosa brilhante · bala rosa vampiro" },
  { id: "titulo_fogo", slot: "title", name: "Título EM CHAMAS", icon: "🔥", price: 500, color: 0xff6b1e, title: "🔥 EM CHAMAS", desc: "Título + anel de fogo no pé" },
  { id: "titulo_lenda", slot: "title", name: "Título LENDA", icon: "👑", price: 1000, color: 0xffd23e, title: "👑 LENDA", desc: "Título + anel dourado no pé" },
  /* Animacoes (emotes) do boneco: compra 1x, fica na conta pra sempre,
     so visual (sem vantagem). O 👋 Acenar e gratis e nao passa pela loja. */
  { id: "emote_passinho", slot: "emote", name: "Passinho", icon: "🕺", price: 300, color: 0x37d67a, desc: "Animação: passinho dançando no lugar" },
  { id: "emote_comemorar", slot: "emote", name: "Comemorar", icon: "🙌", price: 350, color: 0xffd23e, desc: "Animação: braços pra cima comemorando" },
  { id: "emote_rir", slot: "emote", name: "Rir / Zoar", icon: "😂", price: 400, color: 0xffb02e, desc: "Animação: rindo e zoando o adversário" },
  { id: "emote_forte", slot: "emote", name: "Pose de Forte", icon: "💪", price: 450, color: 0xff6b1e, desc: "Animação: pose de forte mostrando o braço" },
  { id: "emote_coracao", slot: "emote", name: "Coração", icon: "❤️", price: 500, color: 0xff4d6d, desc: "Animação: coração com os braços pra cima" },
  { id: "emote_danca_fogo", slot: "emote", name: "Dança do Fogo", icon: "💃", price: 650, color: 0xff3b30, desc: "Animação: dança do fogo com giro e balanço" },
  { id: "emote_sentar", slot: "emote", name: "Sentar", icon: "🪑", price: 800, color: 0xb45cff, desc: "Animação: senta no chão relaxando" }
];

/* ===== SKIN DE ARMA CRIADA PELO DONO (v17:50) =====
   Vice cria as skins no Painel do dono: cada skin nasce pra UMA arma
   (nome, emoji, cores, desenho, raridade, preco, atributo) e fica
   guardada no banco (config.customGunSkins), sem sumir no deploy.
   Nada de encher todas as armas com todas as skins: arma sem skin
   criada mostra so o legado de quem ja tinha. As 12 antigas acima
   sao LEGADO (4 fuzis de foto dele continuam nos fuzis). */
const GUN_WEAPON_NAMES = { pistola: "Pistola", rifle: "Rifle Rápido",
  escopeta: "Escopeta", fuzil: "Fuzil Pesado", mp40: "MP40", ump: "UMP",
  awm: "AWM", scar: "SCAR", uzi: "Mini Uzi" };
const GUN_THEMES = {
  ouro:       { label: "Dourada",       icon: "🔫", color: 0xffc400, desc: "Ouro desenhado brilhante · bala dourada" },
  neon:       { label: "Neon",          icon: "✨", color: 0x00e6b0, desc: "Circuito neon brilhante · bala verde neon" },
  chamas:     { label: "Chamas",        icon: "🔥", color: 0xff6b1e, desc: "Desenho de fogo brilhante · bala laranja fogo" },
  gelo:       { label: "Gelo Cristal",  icon: "❄️", color: 0x9fe4ff, desc: "Cristais de gelo brilhantes · bala azul gelo" },
  raio:       { label: "Raio Neon",     icon: "⚡", color: 0x7a3cff, desc: "Raio neon brilhante · bala roxa elétrica" },
  caveira:    { label: "Caveira",       icon: "💀", color: 0xe8e2d4, desc: "Caveiras desenhadas · bala branca osso" },
  galaxia:    { label: "Galáxia",       icon: "🌌", color: 0x2a1450, desc: "Estrelas e nebulosa rosa · bala rosa galáxia" },
  dragao:     { label: "Dragão",        icon: "🐉", color: 0x0f5a34, desc: "Escamas de dragão douradas · bala verde dragão" },
  lava:       { label: "Lava Viva",     icon: "🌋", color: 0xff3b12, desc: "Preto com lava vermelha brilhante · bala laranja fogo" },
  neoncaveira:{ label: "Caveira Neon",  icon: "💀", color: 0x9b30ff, desc: "Preto com caveira e neon roxo · bala roxa neon" },
  cristal:    { label: "Cristal de Gelo", icon: "❄️", color: 0x7fdcff, desc: "Gelo azul cristalino · bala azul gelo" },
  reigalaxia: { label: "Rei Galáxia",   icon: "👑", color: 0xffc400, desc: "Preto, dourado e galáxia roxa · bala roxa dourada" }
};
const LEGACY_GUN_IDS = ITEMS.filter((i) => i.slot === "gun" && !i.weapon)
  .map((i) => i.id);
/* Itens SO por diamantes. Ouro e moeda ganha jogando (sem troca). */
const ITEM_GOLD_PRICE = {}; /* itens so por diamantes */
const ITEM_BY_ID = {};
ITEMS.forEach((i) => { ITEM_BY_ID[i.id] = i; });
const MASTER_ITEM_IDS = ITEMS.filter((i) => i.masterOnly).map((i) => i.id);
function hasMaster(p) {
  const r = (p && p.ranked) || {};
  return Math.floor(Number(r.masterSeasons) || 0) > 0 ||
         Math.floor(Number(r.points) || 0) >= 3600;
}
function grantMasterItems(p) {
  if (!p || !hasMaster(p)) return false;
  if (!Array.isArray(p.items)) p.items = [];
  let changed = false;
  for (const id of MASTER_ITEM_IDS)
    if (!p.items.includes(id)) { p.items.push(id); changed = true; }
  return changed;
}
const GUN_DESIGNS = Object.keys(GUN_THEMES);
/* Atributo SO nas 4 skins do print E so no Rifle Rapido (pedido do
   Vice): ⚡ Velocidade +2 nelas no rifle; pistola/escopeta/fuzil
   pesado/MP40/UMP/AWM/SCAR/Mini Uzi e qualquer outra skin (legado
   generico ou criada no painel) ficam SEM atributo. O catalogo
   marca attrs so nas 4 e o cliente/servidor so aplicam no rifle. */
const GUN_ATTR_SKINS = { arma_dragao_fogo: 1, arma_caveira_neon: 1,
  arma_samurai_gelo: 1, arma_rei_galaxia: 1 };
function attrsForItem(i) {
  return i && GUN_ATTR_SKINS[i.id] ? { velocidade: 2 } : null;
}
function stripAttrDesc(desc) {
  return String(desc || "").replace(
    /\s*·\s*(⚡ Velocidade|💥 Dano|🔄 Recarga|🎯 Precisão) \+\d/g, "");
}
function publicCustomSkin(it) {
  /* skin criada antiga com atributo no banco: perde o atributo na
     leitura (sem apagar a skin nem a posse de quem comprou) */
  return Object.assign({}, it, { attrs: null, desc: stripAttrDesc(it.desc) });
}
function customGunSkins(state) {
  const list = state && state.config && state.config.customGunSkins;
  return Array.isArray(list) ? list.map(publicCustomSkin) : [];
}
function allItems(state) { return ITEMS.concat(customGunSkins(state)); }
/* registro dinamico: skin criada/apagada continua valida pra quem
   comprou/equipou (apagar so tira da loja, nao do jogador) */
function syncCustomSkins(state) {
  for (const id of Object.keys(ITEM_BY_ID))
    if (ITEM_BY_ID[id].custom) delete ITEM_BY_ID[id];
  for (const it of customGunSkins(state)) ITEM_BY_ID[it.id] = it;
}
function cleanColor(v, fallback) {
  if (typeof v === "number" && isFinite(v)) return v & 0xffffff;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(v || "").trim());
  return m ? parseInt(m[1], 16) : fallback;
}
function cleanCustomGunSkin(body, existing) {
  const weapon = GUN_WEAPONS.includes(String(body.weapon || ""))
    ? String(body.weapon) : (existing && existing.weapon) || null;
  if (!weapon) fail(400, "Escolhe a arma da skin.");
  const name = String(body.name || (existing && existing.name) || "")
    .trim().slice(0, 40);
  if (name.length < 2) fail(400, "Dá um nome pra skin (2 a 40 letras).");
  const design = GUN_DESIGNS.includes(String(body.design || ""))
    ? String(body.design) : (existing && existing.design) || "chamas";
  const theme = GUN_THEMES[design];
  const icon = String(body.icon || (existing && existing.icon) || theme.icon)
    .trim().slice(0, 8) || theme.icon;
  const color = cleanColor(body.color, existing ? existing.color : theme.color);
  const glow = cleanColor(body.glow != null ? body.glow : body.bullet,
    existing ? existing.glow : color);
  const bullet = cleanColor(body.bullet != null ? body.bullet : body.glow,
    existing ? existing.bullet : glow);
  const rarity = ["comum", "rara", "epica", "lendaria", "mitica"]
    .includes(String(body.rarity || ""))
    ? (body.rarity === "comum" ? null : body.rarity)
    : (existing ? existing.rarity : null);
  let price = Math.round(Number(body.price != null ? body.price
    : existing ? existing.price : 650));
  if (!isFinite(price) || price < 0 || price > 1000000)
    fail(400, "Preço inválido (0 a 1.000.000 de diamantes).");
  /* skin criada nasce SEM atributo (attrKey/attrs do pedido sao
     ignorados); atributo e so das 4 skins do Rifle Rapido */
  const attrs = null;
  const desc = stripAttrDesc(String(body.desc || "").trim().slice(0, 140)) ||
    (theme.desc + " · só pra " + GUN_WEAPON_NAMES[weapon]);
  return { weapon, name, icon, color, glow, bullet, design, rarity,
           price, attrs, desc };
}

/* ===== SKIN PROPRIA POR ARMA (igual Free Fire) =====
   Cada arma tem seu slot: equipped.guns = { rifle:skinId, scar:... }.
   Posse: id "puro" (compra antiga) vale pra TODAS as armas (migracao
   sem perder nada e sem cobrar de novo); compra nova feita na aba de
   uma arma guarda "skinId@arma" e vale so naquela arma.
   equipped.gun continua como espelho da arma principal (rifle ou a
   primeira equipada) pro lobby/perfil/codigo antigo. */
const GUN_WEAPONS = ["pistola", "rifle", "escopeta", "fuzil", "mp40",
                     "ump", "awm", "scar", "uzi"];
function cleanGunWeapon(w) {
  return GUN_WEAPONS.includes(String(w || "")) ? String(w) : null;
}
function ownsGunSkin(player, itemId, weapon) {
  if (!player || !Array.isArray(player.items)) return false;
  const item = ITEM_BY_ID[itemId];
  // skin individual de uma arma: so vale nela (nem posse pura antiga)
  if (item && item.weapon) return weapon === item.weapon &&
    (player.items.includes(itemId) ||
     player.items.includes(itemId + "@" + weapon));
  if (player.items.includes(itemId)) return true;      // legado: compra antiga vale em todas
  return !!weapon && player.items.includes(itemId + "@" + weapon);
}
function gunSkinWeaponError(item, weapon) {
  if (item && item.weapon && weapon !== item.weapon)
    return "Essa skin é só da " + GUN_WEAPON_NAMES[item.weapon] + ".";
  return null;
}
function normalizeEquipped(player) {
  if (!player.equipped || typeof player.equipped !== "object")
    player.equipped = { skin: null, pants: null, gun: null, title: null, emote: null };
  const eq = player.equipped;
  if (!eq.guns || typeof eq.guns !== "object" || Array.isArray(eq.guns)) {
    eq.guns = {};
    // conta antiga: a skin unica valia em todas as armas -> preenche todas
    if (eq.gun && ITEM_BY_ID[eq.gun] && ITEM_BY_ID[eq.gun].slot === "gun")
      for (const w of GUN_WEAPONS) eq.guns[w] = eq.gun;
  }
  for (const w of Object.keys(eq.guns)) {
    const id = eq.guns[w];
    if (!GUN_WEAPONS.includes(w) || !id || !ITEM_BY_ID[id] ||
        ITEM_BY_ID[id].slot !== "gun" ||
        (ITEM_BY_ID[id].weapon && ITEM_BY_ID[id].weapon !== w) ||
        !ownsGunSkin(player, id, w))
      delete eq.guns[w];
  }
  if (eq.pants === undefined) eq.pants = null;
  /* conjunto do Mestre equipado so vale com Mestre de verdade */
  for (const slot of ["skin", "pants"]) {
    const it = eq[slot] && ITEM_BY_ID[eq[slot]];
    if (eq[slot] && (!it || it.slot !== slot ||
        (it.masterOnly && (!hasMaster(player) ||
          !(player.items || []).includes(eq[slot])))))
      eq[slot] = null;
  }
  eq.gun = eq.guns.rifle || null;
  if (!eq.gun) for (const w of GUN_WEAPONS) if (eq.guns[w]) { eq.gun = eq.guns[w]; break; }
  return eq;
}
function gunPriceFor(state, item, weapon) {
  const prices = state.config.itemPrices || {};
  if (weapon && prices[item.id + "@" + weapon] != null)
    return prices[item.id + "@" + weapon];
  return prices[item.id] != null ? prices[item.id] : item.price;
}

/* ================= LEVEL DO JOGADOR (maximo 100) =================
   XP total guardado na conta; level derivado da curva (comeco rapido,
   depois devagar). Subir de level paga ouro bonus 1 unica vez por
   level (levelBonusPaidUpTo). So progresso/cosmetico: sem vantagem. */
const LEVEL_MAX = 100;
const XP_MATCH_CAP = 400;          // teto de XP por partida reportada
const XP_IMPORT_CAP = 5000;        // teto do XP local importado ao criar conta
function xpForNext(level) {        // XP pra sair do level atual pro proximo
  if (level >= LEVEL_MAX) return null;
  const k = Math.max(0, Math.floor(level) - 1);
  return Math.round(40 + 6 * k + 0.18 * k * k);
}
function xpThreshold(level) {      // XP total pra ESTAR neste level
  let total = 0;
  for (let l = 1; l < Math.min(level, LEVEL_MAX); l++) total += xpForNext(l);
  return total;
}
function levelFromXp(xp) {
  let total = Math.max(0, Math.floor(Number(xp) || 0));
  let level = 1, rest = total;
  while (level < LEVEL_MAX) {
    const need = xpForNext(level);
    if (rest < need) break;
    rest -= need; level++;
  }
  const next = xpForNext(level);
  return { level, xp: total, into: level >= LEVEL_MAX ? 0 : rest,
           next, maxed: level >= LEVEL_MAX };
}
/* Recompensa de level EDITAVEL pelo dono no painel (config.levelRewards):
   base + porLevel x level; marcos 10/25/50/100 tem valor proprio.
   0 desliga. Vale pros proximos level ups, sem mexer no ja pago. */
const LEVEL_REWARDS_DEFAULT = { base: 20, perLevel: 1, m10: 200, m25: 500, m50: 1000, m100: 3000 };
function cleanLevelRewards(cfg) {
  const d = LEVEL_REWARDS_DEFAULT, out = {};
  for (const k of Object.keys(d)) {
    const n = Math.round(Number(cfg && cfg[k]));
    out[k] = Number.isFinite(n) && n >= 0 && n <= 100000 ? n : d[k];
  }
  return out;
}
function levelBonus(level, rewardsCfg) {  // ouro ao alcancar este level
  const r = cleanLevelRewards(rewardsCfg);
  if (level >= 100) return r.m100;
  if (level === 50) return r.m50;
  if (level === 25) return r.m25;
  if (level === 10) return r.m10;
  return r.base + r.perLevel * level;
}
/* XP de uma partida calculado NO SERVIDOR a partir das estatisticas
   (cliente nao manda o valor): eliminacao 25, capa +15, sobreviver
   1 XP/5s (teto 60), participacao 20 (partida de 45s+), posicao no
   solo (BOOYAH 120, top3 60, top5 30). Teto total por partida. */
function xpForMatch(st) {
  st = st || {};
  const clampInt = (v, a, b) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a;
  };
  const kills = clampInt(st.kills, 0, 20);
  const capas = clampInt(st.capas, 0, kills);
  const seconds = clampInt(st.seconds, 0, 3600);
  const online = st.mode === "online";
  const contra = st.mode === "contra";
  const place = online ? 0 : clampInt(st.place, 0, 14);
  const won = contra ? !!st.won : (!online && !!st.won && place === 1);
  let xp = kills * 25 + capas * 15;
  if (seconds >= 30) xp += Math.min(60, Math.floor(seconds / 5));
  if (seconds >= 45) xp += 20;
  if (won) xp += 120;
  else if (place >= 2 && place <= 3) xp += 60;
  else if (place >= 4 && place <= 5) xp += 30;
  return Math.min(XP_MATCH_CAP, xp);
}

/* OURO ganho jogando (editavel no painel: config.goldRewards).
   Creditado junto do XP, 1x por partida (mesmo matchId/teto). */
const GOLD_REWARDS_DEFAULT = { kill: 10, capa: 5, survive: 20, participation: 10,
                               win: 100, top3: 50, top5: 25, cap: 300 };
const GOLD_IMPORT_CAP = 5000;
function cleanGoldRewards(cfg) {
  const d = GOLD_REWARDS_DEFAULT, out = {};
  for (const k of Object.keys(d)) {
    const n = Math.round(Number(cfg && cfg[k]));
    out[k] = Number.isFinite(n) && n >= 0 && n <= 100000 ? n : d[k];
  }
  return out;
}
function goldForMatch(st, rewardsCfg) {
  const r = cleanGoldRewards(rewardsCfg);
  st = st || {};
  const clampInt = (v, a, b) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a;
  };
  const kills = clampInt(st.kills, 0, 20);
  const capas = clampInt(st.capas, 0, kills);
  const seconds = clampInt(st.seconds, 0, 3600);
  const online = st.mode === "online";
  const contra = st.mode === "contra";
  const place = online ? 0 : clampInt(st.place, 0, 14);
  const won = contra ? !!st.won : (!online && !!st.won && place === 1);
  let gold = kills * r.kill + capas * r.capa;
  if (seconds >= 30) gold += Math.min(r.survive, Math.floor(seconds / 5));
  if (seconds >= 45) gold += r.participation;
  if (won) gold += r.win;
  else if (place >= 2 && place <= 3) gold += r.top3;
  else if (place >= 4 && place <= 5) gold += r.top5;
  return Math.min(r.cap, gold);
}


/* ================= MODO RANQUEADA estilo Free Fire =================
   Pontuacao classica do FF: comeca Bronze 1 com 1000 pontos.
   Bronze 1/2/3: 1000/1100/1200; Prata 1/2/3: 1300/1400/1500;
   Ouro 1/2/3/4: 1600/1725/1850/1975;
   Platina 1/2/3/4: 2100/2225/2350/2475;
   Diamante 1/2/3/4: 2600/2725/2850/2975;
   Heroico 3200, Mestre 3600+. Rotulo com numero arabico.
   Ganho/perda: colocacao manda (BOOYAH rende bem), kill soma,
   capa soma um pouco; morrer cedo nas patentes altas perde ponto;
   Bronze/Prata tem protecao (nao perde). Pontos da partida online
   sao calculados AQUI a partir do resultado real da sala (servidor
   decide colocacao/kills), 1x por jogador/partida. */
const RANK_TIERS = [
  { key:"bronze",   name:"Bronze",   color:"#c47b4a", divs:[1000,1100,1200] },
  { key:"prata",    name:"Prata",    color:"#cfd8e3", divs:[1300,1400,1500] },
  { key:"ouro",     name:"Ouro",     color:"#ffd23e", divs:[1600,1725,1850,1975] },
  { key:"platina",  name:"Platina",  color:"#4de3c2", divs:[2100,2225,2350,2475] },
  { key:"diamante", name:"Diamante", color:"#53c8ff", divs:[2600,2725,2850,2975] },
  { key:"heroico",  name:"Heroico",  color:"#ff5a5a", divs:[3200] },
  { key:"mestre",   name:"Mestre",   color:"#c77dff", divs:[3600] }
];
const RANK_START_POINTS = 1000;
const RANK_PLACE_POINTS = { 1:38, 2:30, 3:25, 4:20, 5:16, 6:12, 7:9,
                            8:6, 9:3, 10:0, 11:-3, 12:-6, 13:-9, 14:-12 };
const RANK_REWARDS_DEFAULT = { bronze:200, prata:400, ouro:700, platina:1200,
                               diamante:2000, heroico:3500, mestre:6000 };
const RANK_IMPORT_CAP = 2600; // pontos locais importados: teto Diamante 1
function rankFromPoints(points) {
  const pts = Math.max(RANK_START_POINTS, Math.floor(Number(points) || RANK_START_POINTS));
  let cur = null, nextAt = null;
  for (let ti = 0; ti < RANK_TIERS.length; ti++) {
    const tier = RANK_TIERS[ti];
    for (let di = 0; di < tier.divs.length; di++) {
      if (pts >= tier.divs[di]) {
        cur = { key:tier.key, name:tier.name, color:tier.color, tier:ti,
                div:di + 1, floor:tier.divs[di] };
      } else if (nextAt == null) nextAt = tier.divs[di];
    }
  }
  if (!cur) cur = { key:"bronze", name:"Bronze", color:RANK_TIERS[0].color,
                    tier:0, div:1, floor:1000 };
  const hasDiv = RANK_TIERS[cur.tier].divs.length > 1;
  return { key:cur.key, name:cur.name, color:cur.color, tier:cur.tier,
           div:cur.div, label:cur.name + (hasDiv ? " " + cur.div : ""),
           points:pts, floor:cur.floor, nextAt:nextAt,
           into:pts - cur.floor,
           span:nextAt ? nextAt - cur.floor : 0 };
}
function cleanRankRewards(cfg) {
  const out = {};
  for (const k of Object.keys(RANK_REWARDS_DEFAULT)) {
    const n = Math.round(Number(cfg && cfg[k]));
    out[k] = Number.isFinite(n) && n >= 0 && n <= 1000000
      ? n : RANK_REWARDS_DEFAULT[k];
  }
  return out;
}
/* QUITOU da ranqueada: punicao extra alem da colocacao do momento.
   Sobe com a patente (Bronze/Prata 10, Ouro 15, Platina 20,
   Diamante 25, Heroico 30, Mestre 40). Quem quita nao ganha ponto
   de colocacao/kill: o total e sempre perda (protecao nao vale). */
function rankedQuitPenalty(points) {
  const pts = Math.max(RANK_START_POINTS, Math.floor(Number(points) || RANK_START_POINTS));
  if (pts >= 3600) return 40;
  if (pts >= 3200) return 30;
  if (pts >= 2600) return 25;
  if (pts >= 2100) return 20;
  if (pts >= 1600) return 15;
  return 10;
}
function rankedDelta(points, st) {
  st = st || {};
  const ci = (v, a, b) => { const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
  const place = ci(st.place, 1, 14);
  /* tetos plausiveis numa sala de 14: quem ficou em #p nao pode ter
     eliminado mais que os que morreram antes dele */
  const kills = ci(st.kills, 0, st.team ? 13 : Math.min(13, 14 - place));
  const capas = ci(st.capas, 0, kills);
  const seconds = ci(st.seconds, 0, 3600);
  let delta = (RANK_PLACE_POINTS[place] || 0) +
              Math.min(16, kills * 2) + Math.min(4, capas);
  const pts = Math.max(RANK_START_POINTS, Math.floor(Number(points) || RANK_START_POINTS));
  if (delta > 0) {
    if (pts >= 3600) delta = Math.round(delta * 0.75);      // Mestre: sobe devagar
    else if (pts >= 3200) delta = Math.round(delta * 0.85); // Heroico
  } else if (delta < 0) {
    if (pts < 1600) delta = 0;                              // protecao Bronze/Prata
    else if (pts >= 3600) delta = Math.round(delta * 2);    // Mestre: cair doi
    else if (pts >= 3200) delta = Math.round(delta * 1.7);
    else if (pts >= 2600) delta = Math.round(delta * 1.4);
  }
  if (seconds < 10 && delta > 0) delta = 0; // partida relampago nao rende
  const quit = !!(st && st.quit);
  const penalty = quit ? rankedQuitPenalty(pts) : 0;
  if (quit) delta = Math.min(delta, 0) - penalty;
  return { delta, place, kills, capas, quit, penalty };
}
function ensureRankedPlayer(p) {
  let changed = false;
  if (!p.ranked || typeof p.ranked !== "object") { p.ranked = {}; changed = true; }
  const r = p.ranked;
  const pts = Math.floor(Number(r.points));
  if (!Number.isFinite(pts) || pts < RANK_START_POINTS) {
    r.points = RANK_START_POINTS; changed = true;
  } else if (r.points !== pts) { r.points = pts; changed = true; }
  for (const k of ["matches", "booyahs", "bestPlace", "quits",
                   "masterSeasons", "heroSeasons",
                   "masterSeason", "heroSeason"]) {
    const v = Math.max(0, Math.floor(Number(r[k]) || 0));
    if (r[k] !== v) { r[k] = v; changed = true; }
  }
  if (!Array.isArray(r.reports)) { r.reports = []; changed = true; }
  if (!Array.isArray(r.history)) { r.history = []; changed = true; }
  if (p.localRankedImported == null) { p.localRankedImported = false; changed = true; }
  return changed;
}
/* CONTADOR DE MESTRE estilo FF: quantas TEMPORADAS o jogador pegou
   Mestre (3600+) — e Heroico (3200+) junto. Conta 1x por temporada
   na primeira vez que atinge; cair de patente depois nao desconta,
   e a proxima temporada pode contar de novo. Salvo na conta. */
function noteRankPeak(p, season) {
  ensureRankedPlayer(p);
  const s = Math.max(1, Math.floor(Number(season) || 1));
  let changed = false;
  if (p.ranked.points >= 3200 && p.ranked.heroSeason !== s) {
    p.ranked.heroSeason = s; p.ranked.heroSeasons += 1; changed = true;
  }
  if (p.ranked.points >= 3600 && p.ranked.masterSeason !== s) {
    p.ranked.masterSeason = s; p.ranked.masterSeasons += 1; changed = true;
  }
  /* pegou Mestre (agora ou em temporada passada): camisa + calca
     desbloqueiam pra sempre, sem comprar */
  if (grantMasterItems(p)) changed = true;
  return changed;
}
function rankedPublic(p) {
  ensureRankedPlayer(p);
  const info = rankFromPoints(p.ranked.points);
  return Object.assign(info, { matches:p.ranked.matches,
    booyahs:p.ranked.booyahs, bestPlace:p.ranked.bestPlace,
    quits:p.ranked.quits || 0,
    masterSeasons:p.ranked.masterSeasons || 0,
    heroSeasons:p.ranked.heroSeasons || 0,
    history:(p.ranked.history || []).slice(-10) });
}
/* ================= CONTRA SQUAD 4x4 =================
   Patente PROPRIA (nao mistura com a ranqueada battle royale):
   mesma escala Bronze 1000 -> Mestre 3600, pontos/historico/
   estatisticas separados. Vitoria +25 (+2 por eliminacao, teto
   +20), derrota -15 (+1 por eliminacao, teto +10), empate +5,
   quitar -30. Piso 1000. Online quem manda e o servidor da sala;
   solo com bots reporta com tetos e idempotencia por matchId. */
function ensureCsPlayer(p) {
  let changed = false;
  if (!p.counterSquad || typeof p.counterSquad !== "object") {
    p.counterSquad = {}; changed = true;
  }
  const c = p.counterSquad;
  const pts = Math.floor(Number(c.points));
  if (!Number.isFinite(pts) || pts < RANK_START_POINTS) {
    c.points = RANK_START_POINTS; changed = true;
  } else if (c.points !== pts) { c.points = pts; changed = true; }
  for (const k of ["matches", "wins", "losses", "draws", "kills",
                   "deaths", "quits", "bestStreak", "streak",
                   "masterSeasons", "masterSeason"]) {
    const v = Math.max(0, Math.floor(Number(c[k]) || 0));
    if (c[k] !== v) { c[k] = v; changed = true; }
  }
  if (!Array.isArray(c.reports)) { c.reports = []; changed = true; }
  if (!Array.isArray(c.history)) { c.history = []; changed = true; }
  return changed;
}
function csDelta(points, st) {
  st = st || {};
  const ci = (v, a, b) => { const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
  const kills = ci(st.kills, 0, 28);
  const pts = Math.max(RANK_START_POINTS,
    Math.floor(Number(points) || RANK_START_POINTS));
  let delta;
  if (st.quit) delta = -30;
  else if (st.draw) delta = 5 + Math.min(10, kills);
  else if (st.won) delta = 25 + Math.min(20, kills * 2);
  else delta = -15 + Math.min(10, kills);
  if (delta > 0 && pts >= 3600) delta = Math.round(delta * 0.75);
  else if (delta > 0 && pts >= 3200) delta = Math.round(delta * 0.85);
  if (delta < 0 && !st.quit && pts >= 3200) delta = Math.round(delta * 1.4);
  return { delta, kills };
}
/* Contador de Mestre do CONTRA SQUAD (Vice): temporadas pegando
   Mestre no CS (3600+), 1x por temporada, igual ao da ranqueada.
   O xN da medalha no perfil so aparece depois de pegar Mestre. */
function noteCsPeak(p, season) {
  ensureCsPlayer(p);
  const s = Math.max(1, Math.floor(Number(season) || 1));
  if (p.counterSquad.points >= 3600 &&
      p.counterSquad.masterSeason !== s) {
    p.counterSquad.masterSeason = s;
    p.counterSquad.masterSeasons += 1;
    return true;
  }
  return false;
}
function csPublic(p) {
  ensureCsPlayer(p);
  const c = p.counterSquad;
  const info = rankFromPoints(c.points);
  return Object.assign(info, { matches:c.matches, wins:c.wins,
    losses:c.losses, draws:c.draws, kills:c.kills, deaths:c.deaths,
    quits:c.quits, streak:c.streak, bestStreak:c.bestStreak,
    masterSeasons:c.masterSeasons || 0,
    winRate:c.matches ? Math.round(c.wins * 100 / c.matches) : 0,
    history:(c.history || []).slice(-10) });
}
/* HISTORICO DE PARTIDAS estilo FF: ultimas 30, todos os modos
   (solo/classico/ranqueada/equipe), salvo na conta. Entrada limpa
   com tetos; dedupe por matchId+modo (report repetido nao duplica). */
const MATCH_MODES = ["solo", "classico", "ranqueada", "equipe", "contra"];
function cleanMatchEntry(raw) {
  const r = (raw && typeof raw === "object") ? raw : {};
  const ci = (v, a, b) => { const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
  let mode = String(r.mode || "solo").toLowerCase();
  if (mode === "online") mode = "classico";
  if (mode === "ranked") mode = r.team ? "equipe" : "ranqueada";
  if (mode === "contra-squad" || mode === "cs") mode = "contra";
  if (!MATCH_MODES.includes(mode)) mode = "solo";
  if (r.team && mode === "ranqueada") mode = "equipe";
  const place = ci(r.place, 0, 14);
  const atRaw = Math.floor(Number(r.at) || 0);
  const now = Date.now();
  return {
    matchId: /^[A-Za-z0-9_-]{1,64}$/.test(String(r.matchId || ""))
      ? String(r.matchId) : null,
    mode, place, total: ci(r.total, 0, 14),
    teamPlace: ci(r.teamPlace, 0, 14), teamCount: ci(r.teamCount, 0, 14),
    kills: ci(r.kills, 0, mode === "contra" ? 28 : 20),
    capas: ci(r.capas, 0, mode === "contra" ? 28 : 20),
    deaths: ci(r.deaths, 0, 28),
    scoreBlue: ci(r.scoreBlue, 0, 4), scoreRed: ci(r.scoreRed, 0, 4),
    rounds: ci(r.rounds, 0, 7),
    team: r.team === "red" || r.team === "blue" ? r.team : null,
    dmg: ci(r.dmg, 0, 99999), seconds: ci(r.seconds, 0, 3600),
    delta: (mode === "ranqueada" || mode === "equipe" ||
            mode === "contra") && r.delta != null
      ? ci(r.delta, -200, 200) : null,
    rankPts: (mode === "ranqueada" || mode === "equipe" ||
              mode === "contra") && r.rankPts != null
      ? ci(r.rankPts, 1000, 99999) : null,
    quit: !!r.quit, penalty: ci(r.penalty, 0, 200),
    won: mode === "contra" ? (!!r.won && !r.quit)
                            : (place === 1 && !r.quit),
    draw: mode === "contra" ? !!r.draw : false,
    at: atRaw > 0 ? Math.min(atRaw, now + 86400000) : now
  };
}
function isGhostMatchEntry(h) {
  /* card fantasma antigo: trecho online virou "classico" sem
     colocacao, dano 0 e matchId de segmento (-s0, -s1...) */
  return !!h && h.mode === "classico" && !h.place && !h.dmg &&
    /-s\d+$/.test(String(h.matchId || ""));
}
function pushMatchHistory(player, raw) {
  if (!Array.isArray(player.matchHistory)) player.matchHistory = [];
  player.matchHistory = player.matchHistory.filter((h) => !isGhostMatchEntry(h));
  const e = cleanMatchEntry(raw);
  if (e.matchId && player.matchHistory.some(
      (h) => h && h.matchId === e.matchId && h.mode === e.mode))
    return false;
  player.matchHistory.push(e);
  player.matchHistory.sort((a, b) => (a.at || 0) - (b.at || 0));
  if (player.matchHistory.length > 30)
    player.matchHistory = player.matchHistory.slice(-30);
  return true;
}
function matchHistoryPublic(p) {
  if (!Array.isArray(p.matchHistory)) p.matchHistory = [];
  /* conta antiga: historico da ranqueada vira historico geral */
  if (!p.matchHistory.length && p.ranked &&
      Array.isArray(p.ranked.history) && p.ranked.history.length)
    p.ranked.history.forEach((h) => pushMatchHistory(p,
      Object.assign({}, h, { mode: h.team ? "equipe" : "ranqueada" })));
  p.matchHistory = p.matchHistory.filter((h) => !isGhostMatchEntry(h));
  return p.matchHistory.slice(-30).map(cleanMatchEntry);
}

function defaultState() {
  const itemPrices = {}, itemGoldPrices = {};
  ITEMS.forEach((i) => { itemPrices[i.id] = i.price;
                         itemGoldPrices[i.id] = ITEM_GOLD_PRICE[i.id] || 0; });
  return {
    version: 0,
    config: {
      pixKey: "", pixName: "", city: "SAO PAULO",
      packages: [
        { id: "p100", coins: 100, priceCents: 200 },
        { id: "p550", coins: 550, priceCents: 1000 },
        { id: "p1200", coins: 1200, priceCents: 2000 },
        { id: "p3200", coins: 3200, priceCents: 5000 }
      ],
      itemPrices, itemGoldPrices, customGunSkins: [],
      characterGoldPrices: Object.assign({}, CHARACTER_GOLD_PRICES_DEFAULT),
      characterDiamondPrices: Object.assign({}, CHARACTER_DIAMOND_PRICES_DEFAULT),
      goldPackages: GOLD_PACKAGES_DEFAULT.map((x)=>({...x})),
      goldRewards: Object.assign({}, GOLD_REWARDS_DEFAULT),
      levelRewards: Object.assign({}, LEVEL_REWARDS_DEFAULT),
      ranked: { season:1, endsAt:0, seasonDays:30,
                rewards:Object.assign({}, RANK_REWARDS_DEFAULT) }
    },
    players: {},   // nomeMinusculo -> jogador (cada um com id unico)
    nextPlayerId: 100001, // proximo ID de jogador (estilo Free Fire)
    donations: [], // doacoes do dono: { playerId, playerName, coins, createdAt }
    balanceChanges: [], // ajustes do dono: { playerId, playerName, currency, from, to, createdAt }
    levelChanges: [], // ajustes de level pelo dono: { playerId, playerName, from, to, createdAt }
    badgeChanges: [], // simbolo de influenciador (so dono): { playerId, playerName, on, createdAt }
    sessions: {},  // sha256(token) -> { player, exp }
    orders: {},    // codigo -> pedido
    mailBroadcasts: [], // avisos pra todos (entregues 1x por conta)
    mailSent: [],  // historico do dono: correios enviados
    /* PAINEL ADMINISTRATIVO (v22:42): banimentos, denuncias,
       alertas anti-hack (so alerta, NUNCA ban automatico), log de
       acoes de admin e historico de alteracoes de conta. */
    bans: [], reports: [], adminLog: [], antihackAlerts: [],
    accountChanges: []
  };
}

class ShopError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new ShopError(status, message); }

/* ---------------- Pix BR Code (copia e cola) ---------------- */
function emv(id, value) {
  const v = String(value);
  return id + String(v.length).padStart(2, "0") + v;
}
function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++)
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    crc &= 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}
function normalizeText(s, max) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9 ]/g, "").trim().toUpperCase().slice(0, max) || "LOJA";
}
function pixCode({ pixKey, pixName, city, priceCents, txid }) {
  const amount = (priceCents / 100).toFixed(2);
  const merchant = emv("00", "br.gov.bcb.pix") + emv("01", pixKey);
  let payload =
    emv("00", "01") +
    emv("26", merchant) +
    emv("52", "0000") +
    emv("53", "986") +
    emv("54", amount) +
    emv("58", "BR") +
    emv("59", normalizeText(pixName, 25)) +
    emv("60", normalizeText(city, 15)) +
    emv("62", emv("05", String(txid).replace(/[^A-Za-z0-9]/g, "").slice(0, 25))) +
    "6304";
  return payload + crc16(payload);
}

/* ---------------- adaptadores de banco ---------------- */
function cleanEnv(v) {
  return String(v || "").trim().replace(/^["']+|["']+$/g, "").trim();
}
function upstashAdapter(url, token) {
  const base = cleanEnv(url).replace(/\/+$/, "");
  token = cleanEnv(token);
  async function command(args) {
    const r = await fetch(base, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args)
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.error)
      throw new Error("upstash: " + ((j && j.error) || ("HTTP " + r.status)));
    return j.result;
  }
  return {
    kind: "upstash",
    async load() {
      const raw = await command(["GET", DB_KEY]);
      return raw ? JSON.parse(raw) : null;
    },
    async saveCas(expectedVersion, doc) {
      const script =
        "local cur = redis.call('GET', KEYS[1])\n" +
        "if cur then\n" +
        "  local ok, v = pcall(cjson.decode, cur)\n" +
        "  if ok and v.version == tonumber(ARGV[1]) then\n" +
        "    redis.call('SET', KEYS[1], ARGV[2]); return 1\n" +
        "  end\n" +
        "  return 0\n" +
        "end\n" +
        "if tonumber(ARGV[1]) == 0 then redis.call('SET', KEYS[1], ARGV[2]); return 1 end\n" +
        "return 0";
      const r = await command(["EVAL", script, "1", DB_KEY, String(expectedVersion), JSON.stringify(doc)]);
      return r === 1 || r === "1";
    }
  };
}

function fileAdapter(file) {
  let queue = Promise.resolve();
  function read() {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { return null; }
  }
  return {
    kind: "arquivo-teste",
    load() { return Promise.resolve(read()); },
    saveCas(expectedVersion, doc) {
      const job = queue.then(() => {
        const cur = read();
        const curVersion = cur ? cur.version : 0;
        if (curVersion !== expectedVersion) return false;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + ".tmp-" + process.pid;
        fs.writeFileSync(tmp, JSON.stringify(doc));
        fs.renameSync(tmp, file);
        return true;
      });
      queue = job.catch(() => {});
      return job;
    }
  };
}

/* ---------------- loja ---------------- */
function createShop(env) {
  env = env || process.env;
  const ownerPassword = String(env.OWNER_PASSWORD || env.SENHA_DONO || "");
  let adapter = null;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN)
    adapter = upstashAdapter(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN);
  else if (env.LOJA_DB_FILE)
    adapter = fileAdapter(String(env.LOJA_DB_FILE));

  const ownerSessions = new Map(); // token -> exp
  /* Conta dona (so ela ve o botao do Painel do dono no cliente):
     ID 100001 por padrao; da pra trocar no Render com OWNER_PLAYER_ID
     e/ou OWNER_PLAYER_NAME. A senha (OWNER_PASSWORD) continua exigida. */
  const ownerPlayerId = Number(env.OWNER_PLAYER_ID || 100001);
  const ownerPlayerName = String(env.OWNER_PLAYER_NAME || "").trim().toLowerCase();
  function isOwnerProfile(p) {
    return !!p && ((ownerPlayerId > 0 && Number(p.id) === ownerPlayerId) ||
      (!!ownerPlayerName && String(p.name || "").toLowerCase() === ownerPlayerName));
  }
  const ipHits = new Map();        // ip|acao -> [timestamps]

  function maintenance() {
    if (!adapter) return "banco_nao_configurado";
    if (!ownerPassword) return "senha_dono_nao_configurada";
    return null;
  }
  function rateLimit(ip, action, max, windowMs) {
    const key = ip + "|" + action;
    const now = Date.now();
    const hits = (ipHits.get(key) || []).filter((t) => now - t < windowMs);
    if (hits.length >= max) fail(429, "Muitas tentativas. Espera um pouquinho e tenta de novo.");
    hits.push(now);
    ipHits.set(key, hits);
    if (ipHits.size > 5000) ipHits.clear();
  }

  /* ===== CORREIO estilo FF (visual/funcionamento, sem logo FF) =====
     Mensagem fica na conta (p.mail), recompensa anexada so credita
     no COLETAR, 1x, validado aqui. Aviso pra todos fica em
     state.mailBroadcasts e e entregue 1x por conta (dedupe), entao
     quem criar conta depois tambem recebe. Limite por conta e texto
     limpo (sem HTML) pra nao virar spam nem quebrar a tela. */
  const MAIL_MAX = 50;
  const MAIL_KINDS = ["manutencao","atualizacao","evento","novidade",
    "ranqueada","compensacao","comunicado","aviso","presente"];
  const MAIL_CHAR_NAMES = { corredor:"🏃 Corredor", medico:"❤️ Médico",
    gelador:"🧱 Gelador", atirador:"🎯 Atirador", cogumelo:"🍄 Cogumelo",
    cacador:"👂 Caçador" };
  const MAIL_BOXES = { bronze:{ name:"Caixa Bronze", icon:"📦" },
    prata:{ name:"Caixa Prata", icon:"🎁" },
    ouro:{ name:"Caixa Ouro", icon:"👑" } };
  function cleanMailText(v, max) {
    return String(v == null ? "" : v)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/[<>]/g, "").trim().slice(0, max);
  }
  function cleanMailReward(state, body) {
    body = body || {};
    const gold = Math.max(0, Math.min(1000000,
      Math.floor(Number(body.gold) || 0)));
    const diamonds = Math.max(0, Math.min(1000000,
      Math.floor(Number(body.diamonds) || 0)));
    let item = null;
    const itemId = cleanMailText(body.itemId, 80);
    if (itemId) {
      item = allItems(state).find((i) => i.id === itemId && !i.deleted) || null;
      if (!item) fail(400, "Item da recompensa não existe.");
      if (item.masterOnly)
        fail(400, "Conjunto do Mestre só pegando Mestre — não vai pelo correio.");
    }
    const characterId = CHARACTERS.includes(String(body.characterId || ""))
      ? String(body.characterId) : null;
    const boxId = MAIL_BOXES[String(body.boxId || "")] ? String(body.boxId) : null;
    if (!gold && !diamonds && !item && !characterId && !boxId) return null;
    return { gold, diamonds,
             itemId: item ? item.id : null,
             itemName: item ? item.name : null,
             itemIcon: item ? (item.icon || "🎁") : null,
             characterId,
             characterName: characterId ? MAIL_CHAR_NAMES[characterId] : null,
             boxId, boxName: boxId ? MAIL_BOXES[boxId].name : null,
             boxIcon: boxId ? MAIL_BOXES[boxId].icon : null };
  }
  function mailExpired(m) {
    return !!(m && m.expiresAt && Date.now() > m.expiresAt);
  }
  function mailPublic(m) {
    return { id:m.id, kind:m.kind || "aviso", title:m.title, body:m.body,
             at:m.at, read:!!m.read, claimed:!!m.claimed,
             expiresAt:m.expiresAt || null, expired:mailExpired(m),
             claimedReward:m.claimedReward || null,
             reward:m.reward || null };
  }
  /* caixa: recompensa aleatoria definida AQUI (servidor), nunca no
     cliente; item sorteado nunca e do Mestre; ja tem = vira ouro */
  function rollMailBox(state, player, boxId) {
    const rnd = (a, b) => a + crypto.randomInt(b - a + 1);
    const roll = crypto.randomInt(100);
    const itemPool = () => allItems(state).filter((i) =>
      !i.masterOnly && !i.deleted && !(player.items || []).includes(i.id));
    const giveItem = (fallbackGold) => {
      const pool = itemPool();
      if (!pool.length) return { gold:fallbackGold, diamonds:0 };
      const it = pool[crypto.randomInt(pool.length)];
      return { gold:0, diamonds:0, itemId:it.id, itemName:it.name,
               itemIcon:it.icon || "🎁" };
    };
    if (boxId === "bronze")
      return roll < 60 ? { gold:rnd(100, 500), diamonds:0 }
                       : { gold:0, diamonds:rnd(10, 50) };
    if (boxId === "prata") {
      if (roll < 40) return { gold:rnd(500, 1500), diamonds:0 };
      if (roll < 75) return { gold:0, diamonds:rnd(50, 150) };
      return giveItem(800);
    }
    if (roll < 30) return { gold:rnd(1500, 4000), diamonds:0 };
    if (roll < 65) return { gold:0, diamonds:rnd(150, 400) };
    return giveItem(2000);
  }
  /* coleta 1 mensagem (1x, mesma gravacao): valida validade e item,
     credita moeda/item/personagem/caixa. Devolve nota + o que entrou. */
  function claimMailReward(state, player, m) {
    if (mailExpired(m)) fail(400, "Essa recompensa expirou. ⏰");
    const reward = cleanMailReward(state, m.reward);
    m.claimed = true; m.read = true;
    const got = { gold:0, diamonds:0 };
    let note = "";
    if (reward) {
      got.gold += reward.gold; got.diamonds += reward.diamonds;
      if (reward.itemId) {
        if ((player.items || []).includes(reward.itemId))
          note = "Tu já tinha esse item, então ele não duplicou.";
        else { player.items.push(reward.itemId);
               got.itemId = reward.itemId; got.itemName = reward.itemName;
               got.itemIcon = reward.itemIcon; }
      }
      if (reward.characterId) {
        const owned = ownedCharacters(player);
        if (owned.includes(reward.characterId))
          note = (note ? note + " " : "") +
            "Tu já tinha esse personagem, então ele não duplicou.";
        else { player.characters = owned.concat(reward.characterId);
               got.characterId = reward.characterId;
               got.characterName = reward.characterName; }
      }
      if (reward.boxId) {
        const box = rollMailBox(state, player, reward.boxId);
        got.gold += box.gold || 0; got.diamonds += box.diamonds || 0;
        if (box.itemId) { player.items.push(box.itemId);
          got.itemId = box.itemId; got.itemName = box.itemName;
          got.itemIcon = box.itemIcon; }
        got.boxId = reward.boxId; got.boxName = reward.boxName;
      }
    }
    if (got.gold) player.gold = (player.gold || 0) + got.gold;
    if (got.diamonds) player.coins += got.diamonds;
    m.claimedReward = got;
    return { note, got };
  }
  /* historico do dono com quem recebeu/leu/resgatou (contagem+lista) */
  /* registro permanente de quem recebeu/leu/resgatou: fica no
     historico do dono mesmo se o jogador apagar a mensagem */
  function mailTrack(state, player, m, field) {
    for (const sent of state.mailSent || []) {
      const match = (sent.broadcastId && m.dedupe === "broadcast:" + sent.broadcastId) ||
                    (sent.mailId && m.id === sent.mailId);
      if (!match) continue;
      if (!Array.isArray(sent.recipients)) sent.recipients = [];
      let r = sent.recipients.find((x) => x.id === (player.id || null));
      if (!r) { r = { id:player.id || null, name:player.name,
                      read:false, claimed:false };
                sent.recipients.push(r); }
      if (field === "read") r.read = true;
      if (field === "claimed") { r.claimed = true; r.read = true; }
    }
  }
  function mailSentPublic(state) {
    return (state.mailSent || []).slice(-30).reverse().map((m) => {
      const recipients = Array.isArray(m.recipients) && m.recipients.length
        ? m.recipients.map((r) => ({ id:r.id, name:r.name,
                                     read:!!r.read, claimed:!!r.claimed })) : [];
      if (!recipients.length)
      for (const p of Object.values(state.players || {}))
        for (const x of p.mail || [])
          if ((m.broadcastId && x.dedupe === "broadcast:" + m.broadcastId) ||
              (m.mailId && x.id === m.mailId))
            recipients.push({ id:p.id || null, name:p.name,
                              read:!!x.read, claimed:!!x.claimed });
      return { title:m.title, body:m.body, kind:m.kind || "aviso",
               target:m.target, sent:m.sent, reward:m.reward || null,
               expiresAt:m.expiresAt || null, createdAt:m.createdAt,
               received:recipients.length,
               readCount:recipients.filter((r) => r.read).length,
               claimedCount:recipients.filter((r) => r.claimed).length,
               recipients:recipients.slice(0, 50) };
    });
  }
  function mailUnread(p) {
    return (p.mail || []).filter((m) => !m.read).length;
  }
  /* v20:08 (Vice): apagada nao volta. mailSeen guarda o dedupe de
     tudo que JA foi entregue pra conta (broadcast/boas-vindas/
     automatica); apagar tira da caixa mas o dedupe fica, entao
     deliverMail nao entrega de novo. Sem isso, apagar broadcast
     fazia a mensagem renascer na proxima abertura do correio. */
  function mailSeen(p) {
    if (!Array.isArray(p.mailSeen)) p.mailSeen = [];
    for (const m of p.mail || [])
      if (m.dedupe && !p.mailSeen.includes(m.dedupe))
        p.mailSeen.push(m.dedupe);
    return p.mailSeen;
  }
  function markMailSeen(p, dedupe) {
    if (!dedupe) return;
    const seen = mailSeen(p);
    if (!seen.includes(dedupe)) seen.push(dedupe);
    /* teto sem perder broadcast/boas-vindas (sao os que reentregam) */
    while (seen.length > 500) {
      const i = seen.findIndex((d) =>
        d !== "boas-vindas" && !String(d).startsWith("broadcast:"));
      if (i < 0) break;
      seen.splice(i, 1);
    }
  }
  function pruneMail(p) {
    if (!Array.isArray(p.mail)) { p.mail = []; return; }
    mailSeen(p); /* dedupe do que sair pelo limite tambem fica */
    while (p.mail.length > MAIL_MAX) {
      let idx = p.mail.findIndex((m) => m.read && (!m.reward || m.claimed));
      if (idx < 0) idx = p.mail.findIndex((m) => !m.reward || m.claimed);
      if (idx < 0) idx = 0; // tudo com recompensa pendente: sai o mais velho
      p.mail.splice(idx, 1);
    }
  }
  function sendMail(p, msg) {
    if (!p) return false;
    if (!Array.isArray(p.mail)) p.mail = [];
    if (msg.dedupe && (mailSeen(p).includes(msg.dedupe) ||
        p.mail.some((m) => m.dedupe === msg.dedupe)))
      return false; // ja entregue (mesmo se apagada): nao volta
    p.mail.push({
      id: "m" + Date.now().toString(36) +
          crypto.randomBytes(4).toString("hex"),
      kind: cleanMailText(msg.kind, 24) || "aviso",
      title: cleanMailText(msg.title, 80) || "📬 Aviso",
      body: cleanMailText(msg.body, 600),
      at: msg.at || Date.now(), read: false, claimed: false,
      expiresAt: msg.expiresAt || null,
      reward: msg.reward || null, dedupe: msg.dedupe || null
    });
    markMailSeen(p, msg.dedupe);
    pruneMail(p);
    const delivered = p.mail.find((m) => m.dedupe && m.dedupe === msg.dedupe);
    return delivered ? delivered.id : p.mail[p.mail.length - 1].id;
  }
  function welcomeMail(p) {
    return sendMail(p, { kind:"boas-vindas", dedupe:"boas-vindas",
      title:"🎉 Bem-vindo ao Zona de Fogo 3D!",
      body:"Boa, " + p.name + "! Aqui no 📬 CORREIO chegam os avisos do jogo: " +
        "temporada nova, recompensas, manutenção, compra Pix confirmada e " +
        "presente do dono. Quando tiver recompensa anexada, toca em " +
        "COLETAR pra pegar. BOOYAH! 🏆" });
  }
  /* entrega avisos pra todos ainda nao recebidos + boas-vindas (conta
     antiga tambem recebe 1x). Devolve true se mexeu. */
  function deliverMail(state, p) {
    let changed = welcomeMail(p);
    for (const b of state.mailBroadcasts || []) {
      if (b.expiresAt && Date.now() > b.expiresAt) continue; // expirado nao entrega
      if (sendMail(p, { kind:b.kind, title:b.title, body:b.body, at:b.at,
                        expiresAt:b.expiresAt || null,
                        reward:b.reward, dedupe:"broadcast:" + b.id })) {
        changed = true;
        mailTrack(state, p, { dedupe:"broadcast:" + b.id }, "received");
      }
    }
    return changed;
  }
  /* AVISO DE ATUALIZACAO (Vice): cada versao nova gera 1 correio
     por conta. Versao futura: trocar version + novidades AQUI (e o
     BUILD_TAG do index.html igual); o broadcast nasce sozinho no
     banco, entrega 1x por conta (mailSeen) e apagado nao volta.
     Sem novidades escritas, cai no texto padrao. */
  const MAIL_UPDATE = { version:"v17:22",
    novidades:"Mira reformulada igual Free Fire: nao puxa " +
      "pro chao, acompanha o inimigo suave sem travar, " +
      "forca da assistencia ajustavel nos Ajustes, " +
      "sensibilidade propria da Mira 2x e da 4x, mira " +
      "por tipo de arma (fuzil, SMG, escopeta, pistola " +
      "e AWM) e luneta mais firme e nitida. Confere nos " +
      "Ajustes: Mira Padrao, Precisa e Controle Total." };
  function ensureMail(state) {
    let changed = false;
    if (!Array.isArray(state.mailBroadcasts)) { state.mailBroadcasts = []; changed = true; }
    if (!Array.isArray(state.mailSent)) { state.mailSent = []; changed = true; }
    /* aviso de atualizacao/manutencao da v16:15: entra 1x no banco e
       chega pra todo mundo (e pra conta nova) pelo correio */
    if (!state.mailBroadcasts.some((b) => b.id === "update-v16-15")) {
      state.mailBroadcasts.push({ id:"update-v16-15", kind:"atualizacao",
        title:"📬 Correio chegou! (v16:15)",
        body:"Atualização no ar: agora tem 📬 CORREIO no lobby, igual ao " +
          "estilo que tu conhece — bolinha vermelha quando tem aviso novo, " +
          "recompensa pra coletar e avisos de temporada, manutenção e Pix. " +
          "Se o jogo travar na manutenção, fecha e abre de novo daqui a pouco.",
        at:Date.now(), reward:null });
      changed = true;
    }
    if (!state.mailBroadcasts.some((b) => b.id === "update-v16-18")) {
      state.mailBroadcasts.push({ id:"update-v16-18", kind:"novidade",
        title:"✨ Correio completo! (v16:18)",
        body:"Novidade no 📬 CORREIO: tipos de aviso (evento, ranqueada, " +
          "compensação…), recompensa de personagem e caixa surpresa, " +
          "botão RECEBER TUDO, apagar lidas e mensagens salvas pra ver " +
          "offline. Recompensa só coleta online, 1x. BOOYAH! 🏆",
        at:Date.now(), reward:null });
      changed = true;
    }
    /* aviso da versao atual: 1 broadcast por versao, pra todo mundo
       e conta nova; dedupe+mailSeen = 1x por conta, apagado nao volta */
    const updId = "update-" + MAIL_UPDATE.version.replace(/[^0-9a-z]/gi, "-");
    if (!state.mailBroadcasts.some((b) => b.id === updId)) {
      state.mailBroadcasts.push({ id:updId, kind:"atualizacao",
        title:"🔄 Jogo atualizado! (" + MAIL_UPDATE.version + ")",
        body:"Saiu a " + MAIL_UPDATE.version + ": " +
          (cleanMailText(MAIL_UPDATE.novidades, 400) ||
           "melhorias e correcoes no jogo") +
          ". Fecha e abre o jogo se a versao no lobby nao for a " +
          MAIL_UPDATE.version + ". BOOYAH! 🏆",
        at:Date.now(), reward:null });
      changed = true;
    }
    if (state.mailBroadcasts.length > 20)
      state.mailBroadcasts = state.mailBroadcasts.slice(-20);
    /* migracao v20:08, 1x: conta que ja existia e apagou boas-vindas/
       aviso de atualizacao/broadcast do dono (registrado em quem
       recebeu) nao recebe de novo. Broadcast com recompensa que a
       conta nunca recebeu continua entregando normalmente. */
    if (!state.mailSeenMigrated) {
      state.mailSeenMigrated = true; changed = true;
      for (const p of Object.values(state.players || {})) {
        markMailSeen(p, "boas-vindas");
        markMailSeen(p, "broadcast:update-v16-15");
        markMailSeen(p, "broadcast:update-v16-18");
        for (const sent of state.mailSent || []) {
          if (!sent.broadcastId) continue;
          const got = (sent.recipients || []).some((r) =>
            (r.id != null && p.id != null && r.id === p.id) ||
            (r.id == null && r.name === p.name));
          if (got) markMailSeen(p, "broadcast:" + sent.broadcastId);
        }
      }
    }
    return changed;
  }

  /* Catalogo salvo no banco pode ser de antes de um item novo existir:
     completa os precos que faltam com o padrao, sem apagar preco/pacote
     que o dono ja editou e sem duplicar a cada reinicio. */
  function ensureCatalogDefaults(state) {
    if (!state.config) state.config = defaultState().config;
    if (!state.config.itemPrices) state.config.itemPrices = {};
    if (!Array.isArray(state.config.customGunSkins))
      state.config.customGunSkins = [];
    syncCustomSkins(state);
    let changed = false;
    for (const item of allItems(state)) {
      if (item.masterOnly) {
        if (state.config.itemPrices[item.id] !== 0) {
          state.config.itemPrices[item.id] = 0; /* recompensa: sem preco */
          changed = true;
        }
      } else if (state.config.itemPrices[item.id] == null) {
        state.config.itemPrices[item.id] = item.price;
        changed = true;
      }
    }
    if (!state.config.itemGoldPrices) { state.config.itemGoldPrices = {}; changed = true; }
    for (const item of allItems(state)) {
      if (state.config.itemGoldPrices[item.id] !== 0) {
        state.config.itemGoldPrices[item.id] = 0; // itens so por diamantes
        changed = true;
      }
    }
    if ("goldExchange" in state.config) { delete state.config.goldExchange; changed = true; }
    const cgp = characterGoldPrices(state.config);
    if (JSON.stringify(cgp) !== JSON.stringify(state.config.characterGoldPrices || null)) {
      state.config.characterGoldPrices = cgp; changed = true;
    }
    const cdp = characterDiamondPrices(state.config);
    if (JSON.stringify(cdp) !== JSON.stringify(state.config.characterDiamondPrices || null)) {
      state.config.characterDiamondPrices = cdp; changed = true;
    }
    const gp = cleanGoldPackages(state.config.goldPackages);
    if (JSON.stringify(gp) !== JSON.stringify(state.config.goldPackages || null)) {
      state.config.goldPackages = gp; changed = true;
    }
    const gr = cleanGoldRewards(state.config.goldRewards);
    if (JSON.stringify(gr) !== JSON.stringify(state.config.goldRewards || null)) {
      state.config.goldRewards = gr; changed = true;
    }
    const lr = cleanLevelRewards(state.config.levelRewards);
    if (JSON.stringify(lr) !== JSON.stringify(state.config.levelRewards || null)) {
      state.config.levelRewards = lr; changed = true;
    }
    if (ensureRankedConfig(state)) changed = true;
    return changed;
  }

  /* Temporada da ranqueada: config no banco (numero, data de fim,
     recompensas em ouro por patente). Venceu a data = recompensa da
     patente de cada um cai em ouro, pontos voltam pra 1000 (Bronze 1)
     e comeca a proxima temporada. Dono tambem reinicia na mao. */
  function cleanRankedConfig(state) {
    if (!state.config.ranked || typeof state.config.ranked !== "object")
      state.config.ranked = {};
    const c = state.config.ranked;
    let changed = false;
    const season = Math.max(1, Math.floor(Number(c.season) || 1));
    if (c.season !== season) { c.season = season; changed = true; }
    const days = Math.max(1, Math.min(365, Math.floor(Number(c.seasonDays) || 30)));
    if (c.seasonDays !== days) { c.seasonDays = days; changed = true; }
    const rewards = cleanRankRewards(c.rewards);
    if (JSON.stringify(rewards) !== JSON.stringify(c.rewards || null)) {
      c.rewards = rewards; changed = true;
    }
    const endsAt = Math.floor(Number(c.endsAt) || 0);
    if (!endsAt) { c.endsAt = Date.now() + days * 86400000; changed = true; }
    else if (c.endsAt !== endsAt) { c.endsAt = endsAt; changed = true; }
    if (!Array.isArray(state.rankedChanges)) { state.rankedChanges = []; changed = true; }
    return changed;
  }
  function rolloverRankedSeason(state, now, force) {
    const c = state.config.ranked;
    if (!force && now < c.endsAt) return false;
    const rewards = cleanRankRewards(c.rewards);
    let paidPlayers = 0, paidGold = 0;
    for (const p of Object.values(state.players || {})) {
      ensureRankedPlayer(p);
      noteRankPeak(p, c.season); // fecha o contador da temporada que acaba
      noteCsPeak(p, c.season); // idem contador de Mestre do CS
      const info = rankFromPoints(p.ranked.points);
      const gold = rewards[info.key] || 0;
      if (gold > 0 && p.ranked.matches > 0) {
        p.gold = (p.gold || 0) + gold; paidPlayers++; paidGold += gold;
      }
      sendMail(p, { kind:"temporada",
        dedupe:"temporada-" + (c.season + 1),
        title:"🏆 Nova temporada ranqueada!",
        body:(gold > 0 && p.ranked.matches > 0
          ? "A temporada acabou e tua recompensa de " +
            gold.toLocaleString("pt-BR") + " 🪙 ouro pela patente " +
            info.label + " já caiu na tua conta. "
          : "A temporada acabou. ") +
          "Começou a Temporada " + (c.season + 1) +
          ": todo mundo volta pra Bronze 1 e a corrida pelo Mestre 👑 recomeça. BOOYAH!" });
      p.ranked.points = RANK_START_POINTS;
      p.ranked.matches = 0; p.ranked.booyahs = 0; p.ranked.bestPlace = 0;
      p.ranked.quits = 0; p.ranked.history = [];
      p.ranked.reports = [];
    }
    c.season += 1;
    c.endsAt = now + c.seasonDays * 86400000;
    state.rankedChanges.push({ type:"season", season:c.season,
      paidPlayers, paidGold, createdAt:now });
    if (state.rankedChanges.length > 200)
      state.rankedChanges = state.rankedChanges.slice(-200);
    return { season:c.season, endsAt:c.endsAt, paidPlayers, paidGold };
  }
  function ensureRankedConfig(state) {
    let changed = cleanRankedConfig(state);
    if (rolloverRankedSeason(state, Date.now(), false)) changed = true;
    /* quem ja esta Heroico/Mestre nesta temporada (conta antiga ou
       pontos dados pelo dono) entra no contador 1x */
    for (const p of Object.values(state.players || {})) {
      if (noteRankPeak(p, state.config.ranked.season)) changed = true;
      if (noteCsPeak(p, state.config.ranked.season)) changed = true;
    }
    return changed;
  }
  function rankedSeasonPublic(state) {
    const c = state.config.ranked || {};
    return { season:c.season || 1, endsAt:c.endsAt || 0,
             seasonDays:c.seasonDays || 30,
             rewards:cleanRankRewards(c.rewards) };
  }
  /* Aplica o resultado REAL da sala ranqueada (colocacao/kills do
     servidor) na conta: 1x por partida (matchId), pontos com teto. */
  function applyRankedResult(player, st, season, state) {
    ensureRankedPlayer(player);
    const matchId = String(st.matchId || "");
    const before = rankFromPoints(player.ranked.points);
    if (matchId && player.ranked.reports.includes(matchId))
      return { already:true, delta:0, pointsBefore:before.points,
               pointsAfter:before.points, rankBefore:before,
               rankAfter:before, promoted:false, demoted:false };
    const r = rankedDelta(player.ranked.points, st);
    player.ranked.points = Math.max(RANK_START_POINTS,
      player.ranked.points + r.delta);
    player.ranked.matches += 1;
    if (r.quit) player.ranked.quits = (player.ranked.quits || 0) + 1;
    if (r.place === 1 && !r.quit) player.ranked.booyahs += 1;
    if (!r.quit && (!player.ranked.bestPlace || r.place < player.ranked.bestPlace))
      player.ranked.bestPlace = r.place;
    /* BOOYAH da ranqueada tambem conta no contador do PERFIL
       (stats.booyahs, o 🏆 BOOYAHS) — antes so somava no contador
       da temporada (ranked.booyahs, que zera) e o perfil nao mexia.
       1x por partida: o dedupe por matchId acima barra repeticao. */
    if (!player.stats || typeof player.stats !== "object")
      player.stats = { matches:0, kills:0, capas:0, booyahs:0, bestPlace:0 };
    if (r.place === 1 && !r.quit)
      player.stats.booyahs = (player.stats.booyahs || 0) + 1;
    if (!r.quit && (!player.stats.bestPlace || r.place < player.stats.bestPlace))
      player.stats.bestPlace = r.place;
    player.ranked.history.push({ matchId:matchId || null, place:r.place,
      kills:r.kills, capas:r.capas, delta:r.delta, quit:!!r.quit,
      rankPts:player.ranked.points,
      penalty:r.penalty || 0, team:!!st.team, at:Date.now() });
    if (player.ranked.history.length > 20)
      player.ranked.history = player.ranked.history.slice(-20);
    pushMatchHistory(player, { matchId:matchId || null,
      mode:st.team ? "equipe" : "ranqueada", place:r.place,
      total:st.total, teamPlace:st.teamPlace, teamCount:st.teamCount,
      kills:r.kills, capas:r.capas, dmg:st.dmg, seconds:st.seconds,
      delta:r.delta, quit:!!r.quit, rankPts:player.ranked.points,
      penalty:r.penalty || 0, at:Date.now() });
    if (matchId) {
      player.ranked.reports.push(matchId);
      if (player.ranked.reports.length > 80)
        player.ranked.reports = player.ranked.reports.slice(-80);
    }
    noteRankPeak(player, season);
    if (state) analyzeMatchAntihack(state, player,
      Object.assign({}, st, { mode:st.team ? "equipe" : "ranqueada",
        kills:r.kills, capas:r.capas }));
    const after = rankFromPoints(player.ranked.points);
    return { already:false, delta:r.delta, quit:!!r.quit,
             penalty:r.penalty || 0, place:r.place, kills:r.kills,
             capas:r.capas, pointsBefore:before.points,
             pointsAfter:after.points, rankBefore:before, rankAfter:after,
             promoted:after.tier > before.tier ||
                      (after.tier === before.tier && after.div > before.div),
             demoted:after.tier < before.tier ||
                     (after.tier === before.tier && after.div < before.div) };
  }
  /* Resultado do CONTRA SQUAD na conta: patente propria, 1x por
     matchId, XP/ouro da partida junto (sem duplicar com /api/loja/xp).
     st: won/draw/quit, scoreBlue/scoreRed, rounds, team, kills,
     deaths, capas, dmg, seconds. */
  function applyCsResult(player, st, state) {
    ensureCsPlayer(player);
    st = st || {};
    const ci = (v, a, b) => { const n = Math.floor(Number(v));
      return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
    const matchId = String(st.matchId || "");
    const before = rankFromPoints(player.counterSquad.points);
    if (matchId && player.counterSquad.reports.includes(matchId))
      return { already:true, delta:0, xpGained:0, goldGained:0,
               pointsBefore:before.points, pointsAfter:before.points,
               rankBefore:before, rankAfter:before,
               promoted:false, demoted:false };
    const clean = {
      matchId: matchId || null, mode:"contra",
      won: !!st.won && !st.quit, draw: !!st.draw && !st.quit,
      quit: !!st.quit,
      scoreBlue: ci(st.scoreBlue, 0, 4), scoreRed: ci(st.scoreRed, 0, 4),
      rounds: ci(st.rounds, 0, 7),
      team: st.team === "red" ? "red" : "blue",
      kills: ci(st.kills, 0, 28), deaths: ci(st.deaths, 0, 28),
      capas: ci(st.capas, 0, 28), dmg: ci(st.dmg, 0, 99999),
      seconds: ci(st.seconds, 0, 3600), total: 8, place: 0
    };
    clean.capas = Math.min(clean.capas, clean.kills);
    const r = csDelta(player.counterSquad.points, clean);
    const c = player.counterSquad;
    c.points = Math.max(RANK_START_POINTS, c.points + r.delta);
    noteCsPeak(player, state && state.config && state.config.ranked
      ? state.config.ranked.season : 1);
    if (state) analyzeMatchAntihack(state, player,
      Object.assign({}, clean, { mode:"contra" }));
    c.matches += 1; c.kills += clean.kills; c.deaths += clean.deaths;
    if (clean.quit) { c.quits += 1; c.losses += 1; c.streak = 0; }
    else if (clean.draw) { c.draws += 1; }
    else if (clean.won) {
      c.wins += 1; c.streak += 1;
      if (c.streak > c.bestStreak) c.bestStreak = c.streak;
    } else { c.losses += 1; c.streak = 0; }
    c.history.push(Object.assign({}, clean, { delta:r.delta,
      rankPts:c.points, at:Date.now() }));
    if (c.history.length > 20) c.history = c.history.slice(-20);
    pushMatchHistory(player, Object.assign({}, clean,
      { delta:r.delta, rankPts:c.points, at:Date.now() }));
    if (matchId) {
      c.reports.push(matchId);
      if (c.reports.length > 80) c.reports = c.reports.slice(-80);
    }
    /* XP/ouro + estatisticas gerais 1x (mesmo matchId no matchReports) */
    let xpRes = { xpGained:0, bonusGold:0, bonusCoins:0,
                  level:levelFromXp(player.xp || 0).level,
                  leveledUp:false };
    let goldGained = 0;
    if (!matchId || !player.matchReports.includes(matchId)) {
      if (!player.stats || typeof player.stats !== "object")
        player.stats = { matches:0, kills:0, capas:0, booyahs:0, bestPlace:0 };
      player.stats.matches += 1;
      player.stats.kills += clean.kills;
      player.stats.capas += clean.capas;
      goldGained = clean.quit ? 0
        : goldForMatch(clean, state && state.config.goldRewards);
      player.gold = (player.gold || 0) + goldGained;
      xpRes = grantXp(player, clean.quit ? 0 : xpForMatch(clean),
                      state && state.config.levelRewards);
      if (matchId) {
        player.matchReports.push(matchId);
        if (player.matchReports.length > 60)
          player.matchReports = player.matchReports.slice(-60);
      }
    }
    const after = rankFromPoints(c.points);
    return Object.assign({ already:false, delta:r.delta,
      quit:clean.quit, won:clean.won, draw:clean.draw,
      scoreBlue:clean.scoreBlue, scoreRed:clean.scoreRed,
      rounds:clean.rounds, team:clean.team, kills:clean.kills,
      deaths:clean.deaths, goldGained,
      pointsBefore:before.points, pointsAfter:after.points,
      rankBefore:before, rankAfter:after,
      promoted:after.tier > before.tier ||
               (after.tier === before.tier && after.div > before.div),
      demoted:after.tier < before.tier ||
              (after.tier === before.tier && after.div < before.div) },
      xpRes);
  }
  /* ID unico e permanente por conta: contas antigas (sem id) recebem o
     proximo numero na primeira leitura/login; o contador fica salvo no
     banco e a gravacao atomica (CAS) impede repetir ID em criacao
     simultanea. ID ja dado nunca muda nem e reaproveitado. */
  function ensurePlayerIds(state) {
    let changed = false;
    if (!Array.isArray(state.donations)) { state.donations = []; changed = true; }
    if (!Array.isArray(state.levelChanges)) { state.levelChanges = []; changed = true; }
    if (!Array.isArray(state.badgeChanges)) { state.badgeChanges = []; changed = true; }
    if ("exchanges" in state) { delete state.exchanges; changed = true; }
    if (!Array.isArray(state.balanceChanges)) { state.balanceChanges = []; changed = true; }
    const players = Object.values(state.players || {});
    const used = new Set();
    let maxId = 100000;
    for (const p of players) {
      const id = Math.floor(Number(p.id));
      if (id >= 100001 && !used.has(id)) { used.add(id); if (id > maxId) maxId = id; }
      else if (p.id != null) { p.id = null; changed = true; } // invalido/duplicado: realoca
    }
    let next = Math.floor(Number(state.nextPlayerId));
    if (!(next > maxId)) { next = maxId + 1; changed = true; }
    // ordem deterministica: conta mais antiga ganha o menor ID livre
    players.filter((p) => !p.id)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) ||
                      String(a.name).localeCompare(String(b.name)))
      .forEach((p) => { p.id = next++; changed = true; });
    if (state.nextPlayerId !== next) { state.nextPlayerId = next; changed = true; }
    return changed;
  }
  /* Conta antiga (sem level): comeca Lv.1 com 0 XP, sem perder saldo,
     itens nem ID. Bonus de level ja alcancado nao e pago de novo. */
  function ensurePlayerLevels(state) {
    let changed = false;
    for (const p of Object.values(state.players || {})) {
      if (!Number.isFinite(Number(p.xp)) || Number(p.xp) < 0) { p.xp = 0; changed = true; }
      p.xp = Math.floor(Number(p.xp));
      const lv = levelFromXp(p.xp).level;
      if (!Number.isFinite(Number(p.levelBonusPaidUpTo))) {
        p.levelBonusPaidUpTo = lv; changed = true;
      }
      if (!Array.isArray(p.matchReports)) { p.matchReports = []; changed = true; }
      if (!Array.isArray(p.matchHistory)) { p.matchHistory = []; changed = true; }
      if (p.localHistoryImported == null) { p.localHistoryImported = false; changed = true; }
      if (p.localXpImported == null) { p.localXpImported = false; changed = true; }
      /* saldo antigo (coins) vira DIAMANTES sem perder nada; ouro comeca 0 */
      if (!Number.isFinite(Number(p.coins)) || Number(p.coins) < 0) { p.coins = 0; changed = true; }
      p.coins = Math.floor(Number(p.coins));
      if (!Number.isFinite(Number(p.gold)) || Number(p.gold) < 0) { p.gold = 0; changed = true; }
      p.gold = Math.floor(Number(p.gold));
      if (p.localGoldImported == null) { p.localGoldImported = false; changed = true; }
      /* estatisticas do perfil (contas antigas ganham zeradas) */
      if (!p.stats || typeof p.stats !== "object") {
        p.stats = { matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 };
        changed = true;
      }
      for (const k of ["matches", "kills", "capas", "booyahs", "bestPlace"]) {
        const v = Math.max(0, Math.floor(Number(p.stats[k]) || 0));
        if (p.stats[k] !== v) { p.stats[k] = v; changed = true; }
      }
      if (p.localStatsImported == null) { p.localStatsImported = false; changed = true; }
      /* simbolo de influenciador: conta antiga comeca sem (so o dono coloca) */
      if (typeof p.influencer !== "boolean") { p.influencer = !!p.influencer; changed = true; }
      /* cor do nome (so o dono troca pelo painel): conta antiga = normal */
      if (p.nameColor != null &&
          !/^#[0-9a-f]{6}$/i.test(String(p.nameColor))) { p.nameColor = null; changed = true; }
      if (typeof p.nameColor === "string" && p.nameColor !== p.nameColor.toLowerCase()) {
        p.nameColor = p.nameColor.toLowerCase(); changed = true;
      }
      /* amigos por ID (estavel mesmo trocando de nome): conta antiga
         comeca sem amigos/pedidos/convites */
      for (const k of ["friends", "friendReqIn", "friendReqOut"]) {
        const clean = Array.isArray(p[k])
          ? [...new Set(p[k].map((v) => Math.floor(Number(v)))
              .filter((v) => v >= 100001 && v !== p.id))] : [];
        if (JSON.stringify(p[k]) !== JSON.stringify(clean)) { p[k] = clean; changed = true; }
      }
      if (!Array.isArray(p.friendInvites)) { p.friendInvites = []; changed = true; }
      if (!Number.isFinite(Number(p.lastSeen))) { p.lastSeen = 0; changed = true; }
      if (ensureRankedPlayer(p)) changed = true;
      if (ensureCsPlayer(p)) changed = true;
      /* BOOYAHs de ranqueada feitos ANTES da correcao so estavam no
         contador da temporada: entram 1 unica vez no perfil. */
      if (p.rankedBooyahsMigrated == null) {
        p.rankedBooyahsMigrated = true; changed = true;
        const rb = Math.max(0, Math.floor(Number(p.ranked.booyahs) || 0));
        if (rb > 0) p.stats.booyahs += rb;
        const rbp = Math.max(0, Math.floor(Number(p.ranked.bestPlace) || 0));
        if (rbp >= 1 && (!p.stats.bestPlace || rbp < p.stats.bestPlace))
          p.stats.bestPlace = rbp;
      }
    }
    return changed;
  }
  function ensureDefaults(state) {
    const a = ensureCatalogDefaults(state);
    const b = ensurePlayerIds(state);
    const c = ensurePlayerLevels(state);
    const d = ensureMail(state);
    const e = ensureAdmin(state);
    return a || b || c || d || e;
  }
  /* Estatisticas do perfil: somam junto do report da partida (1x pelo
     matchId, tetos iguais aos do XP). So exibicao, sem vantagem. */
  function applyMatchStats(player, body) {
    if (!player.stats) player.stats = { matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 };
    const ci = (v, a, b) => { const n = Math.floor(Number(v));
      return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
    const kills = ci(body.kills, 0, 20);
    player.stats.kills += kills;
    player.stats.capas += ci(body.capas, 0, kills);
    if (body.countMatch) player.stats.matches += 1;
    const onlineMode = body.mode === "online";
    const place = onlineMode ? 0 : ci(body.place, 0, 14);
    if (!onlineMode && place >= 1) {
      if (!player.stats.bestPlace || place < player.stats.bestPlace)
        player.stats.bestPlace = place;
      if (body.won && place === 1) player.stats.booyahs += 1;
    }
  }
  /* Credita XP (ja validado) e paga bonus dos levels novos, 1x cada.
     Devolve o resumo pra tela de fim de partida / lobby. */
  function grantXp(player, amount, rewardsCfg) {
    const before = levelFromXp(player.xp || 0);
    /* no Lv.100 (maximo) o XP para de subir */
    const room = Math.max(0, xpThreshold(LEVEL_MAX) -
                            Math.max(0, Math.floor(Number(player.xp) || 0)));
    amount = Math.min(Math.max(0, Math.floor(amount)), room);
    player.xp = Math.max(0, Math.floor(Number(player.xp) || 0)) + amount;
    const after = levelFromXp(player.xp);
    let bonusCoins = 0;
    const paidUpTo = Math.max(1, Math.floor(Number(player.levelBonusPaidUpTo) || 1));
    for (let l = Math.max(2, paidUpTo + 1); l <= after.level; l++)
      bonusCoins += levelBonus(l, rewardsCfg);
    if (after.level > paidUpTo) player.levelBonusPaidUpTo = after.level;
    if (bonusCoins > 0) player.gold = (player.gold || 0) + bonusCoins;
    return { xpGained: amount, bonusGold: bonusCoins,
             levelBefore: before.level, level: after.level,
             leveledUp: after.level > before.level, bonusCoins,
             xp: after.xp, xpInto: after.into, xpNext: after.next,
             maxed: after.maxed };
  }
  /* Cache do documento no processo + fila de gravacao.
     Antes, TODA operacao (comprar, equipar, /me, pedidos, status) fazia
     GET do documento inteiro no Upstash e quem gravava fazia GET+EVAL
     (2 idas ao banco por compra), e o poll da loja disputava o CAS com
     a compra, forcando retry com releitura. Agora: o documento fica em
     memoria (toda escrita passa por mutate, entao o cache esta sempre
     certo), as gravacoes entram numa fila (sem conflito entre si) e
     comprar/equipar fazem 1 ida so ao banco (o EVAL que grava, ainda
     com CAS: se outro processo gravou, o CAS falha, o cache cai e a
     operacao relê e tenta de novo). Leitura nao vai ao banco. */
  let cachedDoc = null;
  let mutateQueue = Promise.resolve();
  async function loadDoc(force) {
    if (cachedDoc && !force) return cachedDoc;
    const loaded = await adapter.load()
      .catch(() => fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!"));
    cachedDoc = loaded || defaultState();
    return cachedDoc;
  }
  function mutate(fn) {
    const job = mutateQueue.then(() => mutateNow(fn));
    mutateQueue = job.catch(() => {});
    return job;
  }
  async function mutateNow(fn) {
    if (!adapter) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
    for (let attempt = 0; attempt < 5; attempt++) {
      const state = await loadDoc(attempt > 0);
      const draft = JSON.parse(JSON.stringify(state));
      const merged = ensureDefaults(draft);
      const out = fn(draft); // pode lancar ShopError (sem gravar)
      if (out && out.__noSave && !merged) return out.value;
      draft.version = state.version + 1;
      prune(draft);
      const saved = await adapter.saveCas(state.version, draft)
        .catch(() => { cachedDoc = null;
                        fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!"); });
      if (saved) {
        cachedDoc = draft;
        return out && out.__noSave ? out.value : out;
      }
      cachedDoc = null; // outro processo gravou: relê e tenta de novo
    }
    fail(409, "Muita gente na loja agora. Tenta de novo.");
  }
  async function read(fn) {
    if (!adapter) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
    const state = await loadDoc(false);
    const draft = JSON.parse(JSON.stringify(state));
    ensureDefaults(draft);
    return fn(draft);
  }
  function prune(state) {
    const now = Date.now();
    for (const [h, s] of Object.entries(state.sessions))
      if (!s || s.exp < now) delete state.sessions[h];
    for (const k of ["donations", "balanceChanges", "levelChanges"])
      if (Array.isArray(state[k]) && state[k].length > 200)
        state[k] = state[k].slice(-200); // historico nao infla o documento
    for (const k of ["adminLog", "accountChanges"])
      if (Array.isArray(state[k]) && state[k].length > 400)
        state[k] = state[k].slice(-400);
    if (Array.isArray(state.antihackAlerts) &&
        state.antihackAlerts.length > 300)
      state.antihackAlerts = state.antihackAlerts.slice(-300);
    if (Array.isArray(state.reports) && state.reports.length > 300)
      state.reports = state.reports.slice(-300);
    if (Array.isArray(state.bans) && state.bans.length > 300)
      state.bans = state.bans.slice(-300);
    const orders = Object.values(state.orders);
    if (orders.length > 600) {
      orders.sort((a, b) => a.createdAt - b.createdAt);
      for (const o of orders.slice(0, orders.length - 600))
        if (o.status !== "aguardando") delete state.orders[o.code];
    }
  }
  function expireOrders(state, now) {
    let changed = false;
    for (const o of Object.values(state.orders))
      if (o.status === "aguardando" && o.expiresAt < now) { o.status = "expirado"; changed = true; }
    return changed;
  }

  /* ----- contas ----- */
  function cleanAccountName(name) {
    const n = String(name || "").replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, 16);
    if (n.length < 3) fail(400, "Nome precisa ter pelo menos 3 letras.");
    return n;
  }
  function cleanRenameName(name) {
    const n = String(name || "").trim().replace(/\s+/g, " ");
    if (n.length < 3 || n.length > 16)
      fail(400, "Nome precisa ter de 3 a 16 caracteres.");
    if (!/^[\p{L}\p{N} _.-]+$/u.test(n))
      fail(400, "Usa só letras, números, espaço, ponto, traço ou _ no nome.");
    return n;
  }
  function checkPin(pin) {
    const p = String(pin || "");
    if (p.length < 4 || p.length > 12) fail(400, "PIN precisa ter de 4 a 12 caracteres.");
    return p;
  }
  function hashPin(pin, salt) {
    return crypto.scryptSync(String(pin), salt, 32).toString("hex");
  }
  function newSession(state, playerKey) {
    const token = crypto.randomBytes(32).toString("hex");
    const h = crypto.createHash("sha256").update(token).digest("hex");
    state.sessions[h] = { player: playerKey, exp: Date.now() + SESSION_TTL_MS };
    return token;
  }
  function authPlayer(state, token) {
    if (!token) fail(401, "Entra na tua conta primeiro.");
    const h = crypto.createHash("sha256").update(String(token)).digest("hex");
    const s = state.sessions[h];
    if (!s || s.exp < Date.now()) fail(401, "Sessão vencida. Entra de novo.");
    const p = state.players[s.player];
    if (!p) fail(401, "Conta não encontrada. Entra de novo.");
    const ban = activeBanOf(state, p);
    if (ban) fail(403, banMessage(ban));
    return { key: s.player, player: p };
  }
  function cleanNameColor(v) {
    if (v == null || v === "" || v === "normal" || v === "padrao") return null;
    const c = String(v).trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(c)) fail(400, "Cor inválida. Escolhe uma cor da paleta.");
    return c;
  }
  function findPlayerByQuery(state, body) {
    const raw = String(body.query != null ? body.query
      : (body.playerId != null ? body.playerId : (body.name || ""))).trim();
    const digits = raw.replace(/[^0-9]/g, "");
    let p = null;
    if (digits && /^\D*\d+\D*$/.test(raw) && Number(digits) >= 100001)
      p = Object.values(state.players).find((x) => x.id === Number(digits)) || null;
    if (!p && raw) p = state.players[raw.toLowerCase()] || null;
    return p;
  }
  function playerById(state, id) {
    return Object.values(state.players).find((x) => x.id === Number(id)) || null;
  }
  /* ===== LIKES estilo FF =====
     Contador salvo na conta (p.likes). Perfil: 1 like por dia por
     jogador (p.likeDays[targetId]=dia BR). Partida/telando: 1 like
     por partida por jogador (p.likeMatches["match|target"]=1).
     Servidor/loja valida: sem like em si mesmo, sem farm infinito. */
  function likeDayKey(now) {
    const d = new Date((now || Date.now()) - 3 * 3600 * 1000); // Brasil -03
    return d.getUTCFullYear() + "-" + (d.getUTCMonth() + 1) + "-" + d.getUTCDate();
  }
  function likesOf(p) { return Math.max(0, Math.floor(Number(p && p.likes) || 0)); }
  function likedToday(me, targetId) {
    return !!(me && me.likeDays && me.likeDays[String(targetId)] === likeDayKey());
  }
  function giveLike(me, target, kind, matchKey) {
    if (!me || !target) fail(404, "Jogador não encontrado.");
    if (me.id === target.id) fail(400, "Não dá pra dar like em você mesmo 😄");
    if (kind === "perfil") {
      if (!me.likeDays || typeof me.likeDays !== "object") me.likeDays = {};
      const day = likeDayKey();
      if (me.likeDays[String(target.id)] === day)
        return { already: true, likes: likesOf(target) };
      me.likeDays[String(target.id)] = day;
      const keys = Object.keys(me.likeDays);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete me.likeDays[k];
    } else {
      if (!me.likeMatches || typeof me.likeMatches !== "object") me.likeMatches = {};
      const key = String(matchKey || "partida").slice(0, 80) + "|" + target.id;
      if (me.likeMatches[key]) return { already: true, likes: likesOf(target) };
      me.likeMatches[key] = 1;
      const keys = Object.keys(me.likeMatches);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete me.likeMatches[k];
    }
    target.likes = likesOf(target) + 1;
    return { already: false, likes: target.likes };
  }

  /* cartao publico de outro jogador (amigos/busca): sem saldo nem PIN */
  function friendCard(state, p, me) {
    const rel = !me ? "none"
      : p.id === me.id ? "self"
      : (me.friends || []).includes(p.id) ? "friend"
      : (me.friendReqOut || []).includes(p.id) ? "sent"
      : (me.friendReqIn || []).includes(p.id) ? "received" : "none";
    return {
      id: p.id || null, name: p.name, nameColor: p.nameColor || null,
      influencer: !!p.influencer, level: levelFromXp(p.xp || 0).level,
      ranked: rankedPublic(p), counterSquad: csPublic(p),
      character: cleanCharacter(p.character),
      skin: (p.equipped && p.equipped.skin) || null,
      pants: (p.equipped && p.equipped.pants) || null,
      gun: (p.equipped && p.equipped.gun) || null,
      title: (p.equipped && p.equipped.title) || null,
      likes: likesOf(p), likedToday: likedToday(me, p.id),
      stats: Object.assign({ matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 },
                           p.stats || {}),
      online: !!p.lastSeen && (Date.now() - p.lastSeen < 2 * 60 * 1000),
      lastSeen: p.lastSeen || 0, relation: rel
    };
  }
  function touchSeen(p) {
    const now = Date.now();
    if (now - (p.lastSeen || 0) > 60 * 1000) { p.lastSeen = now; return true; }
    return false;
  }
  function publicProfile(p) {
    grantMasterItems(p); /* quem ja pegou Mestre ja ve desbloqueado */
    normalizeEquipped(p);
    const lv = levelFromXp(p.xp || 0);
    return {
      id: p.id || null, name: p.name, influencer: !!p.influencer,
      isOwner: isOwnerProfile(p),
      nameColor: p.nameColor || null,
      friendPending: (p.friendReqIn || []).length,
      friendInvites: (p.friendInvites || [])
        .filter((i) => Date.now() - (i.at || 0) < 30 * 60 * 1000).length,
      coins: p.coins,
      diamonds: p.coins, gold: p.gold || 0,
      items: p.items.slice(),
      equipped: Object.assign({}, p.equipped, { guns: Object.assign({}, p.equipped.guns) }),
      level: lv.level, xp: lv.xp, xpInto: lv.into, xpNext: lv.next,
      levelMax: LEVEL_MAX, maxed: lv.maxed,
      character: cleanCharacter(p.character),
      characters: ownedCharacters(p),
      ranked: rankedPublic(p), counterSquad: csPublic(p),
      likes: likesOf(p),
      mailUnread: mailUnread(p),
      matchHistory: matchHistoryPublic(p),
      stats: Object.assign({ matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 },
                           p.stats || {})
    };
  }
  function catalog(state) {
    return {
      packages: state.config.packages.map((p) => ({ id: p.id, coins: p.coins,
        diamonds: p.coins, priceCents: p.priceCents })),
      items: allItems(state).map((i) => {
        const pd = i.masterOnly ? 0
          : state.config.itemPrices[i.id] != null ? state.config.itemPrices[i.id] : i.price;
        const pg = i.masterOnly ? 0
          : state.config.itemGoldPrices && state.config.itemGoldPrices[i.id] != null
          ? state.config.itemGoldPrices[i.id] : (ITEM_GOLD_PRICE[i.id] || 0);
        return {
          id: i.id, slot: i.slot, name: i.name, icon: i.icon,
          desc: attrsForItem(i) ? i.desc : stripAttrDesc(i.desc),
          color: i.color, title: i.title || null, rarity: i.rarity || null,
          attrs: attrsForItem(i), weapon: i.weapon || null,
          design: i.design || null, legacy: i.slot === "gun" && !i.weapon,
          custom: !!i.custom, deleted: !!i.deleted,
          masterOnly: !!i.masterOnly,
          glow: i.glow != null ? i.glow : null,
          bullet: i.bullet != null ? i.bullet : null,
          price: pd, priceDiamonds: pd, priceGold: pg,
          priceByWeapon: i.slot === "gun" ? Object.fromEntries(
            (i.weapon ? [i.weapon] : GUN_WEAPONS)
              .map((w) => [w, gunPriceFor(state, i, w)])) : null,
          currency: pg > 0 && pd <= 0 ? "gold" : "diamonds"
        };
      }),
      characters: CHARACTERS.map((id) => ({ id,
        priceGold: characterGoldPrices(state.config)[id],
        priceDiamonds: characterDiamondPrices(state.config)[id] })),
      goldPackages: cleanGoldPackages(state.config.goldPackages),
      goldRewards: cleanGoldRewards(state.config.goldRewards),
      ranked: rankedSeasonPublic(state),
      pixReady: !!(state.config.pixKey && state.config.pixName)
    };
  }
  function cosmeticsOf(p) {
    if (!p) return { character: "corredor", skin: null, pants: null, gun: null, guns: {}, gunDefs: {}, title: null, level: 1, influencer: false, nameColor: null, ranked: null, counterSquad: null };
    grantMasterItems(p);
    normalizeEquipped(p);
    const gunDefs = {};
    for (const id of Object.values(p.equipped.guns)) {
      const it = ITEM_BY_ID[id];
      if (it && it.custom) gunDefs[id] = { weapon: it.weapon,
        design: it.design, color: it.color, glow: it.glow,
        bullet: it.bullet, attrs: null,
        name: it.name, icon: it.icon };
    }
    return {
      accountId: p.id || null, accountName: p.name,
      character: cleanCharacter(p.character),
      skin: p.equipped.skin || null,
      pants: p.equipped.pants || null,
      gun: p.equipped.gun || null,
      guns: Object.assign({}, p.equipped.guns),
      gunDefs,
      title: p.equipped.title || null,
      influencer: !!p.influencer,
      nameColor: p.nameColor || null,
      level: levelFromXp(p.xp || 0).level, likes: likesOf(p),
      ranked: rankedPublic(p), counterSquad: csPublic(p)
    };
  }

  /* ----- dono / painel administrativo (v22:42) -----
     Niveis: DONO pode tudo. MODERADOR (senha propria, definida
     pelo dono no painel) pode ver jogadores/estatisticas/
     historico, banir TEMPORARIO (max 30 dias), desbanir
     temporario, ver/resolver denuncias, punir pela denuncia
     com ban temporario e revisar alertas anti-hack. Moderador
     NAO bane permanente, NAO mexe em contas (login/e-mail/PIN),
     saldo, precos, config, correio, skins nem pedidos.
     Toda acao de admin cai no state.adminLog. Anti-hack so
     gera ALERTA com evidencia pro admin decidir: NUNCA bane
     sozinho, pra nao punir inocente. */
  function authOwner(token) {
    const sess = ownerSessions.get(String(token || ""));
    if (!sess || sess.exp < Date.now())
      fail(401, "Senha do dono vencida. Entra de novo.");
    return sess; // { exp, level:"dono"|"moderador", name }
  }
  function authAdminLevel(token, level) {
    const sess = authOwner(token);
    if (level === "dono" && sess.level !== "dono")
      fail(403, "Só o dono pode fazer isso. Moderador não tem essa permissão.");
    return sess;
  }
  function ensureAdmin(state) {
    let changed = false;
    for (const k of ["bans", "reports", "adminLog",
                     "antihackAlerts", "accountChanges"])
      if (!Array.isArray(state[k])) { state[k] = []; changed = true; }
    return changed;
  }
  function adminId(prefix) {
    return prefix + Date.now().toString(36) +
      crypto.randomBytes(4).toString("hex");
  }
  function logAdmin(state, sess, action, target, detail) {
    ensureAdmin(state);
    state.adminLog.push({ id:adminId("log"), at:Date.now(),
      by:(sess && sess.name) || "dono",
      level:(sess && sess.level) || "dono", action,
      targetId:target && target.id != null ? target.id : null,
      targetName:target ? target.name : null,
      detail:String(detail || "").slice(0, 300) });
  }
  function activeBanOf(state, player) {
    if (!player) return null;
    ensureAdmin(state);
    const now = Date.now();
    return state.bans.find((b) => b.active &&
      b.playerId === player.id &&
      (b.kind === "permanente" || !b.until || b.until > now)) || null;
  }
  function banMessage(ban) {
    const ate = ban.kind === "permanente" ? "permanente"
      : "até " + new Date(ban.until).toLocaleString("pt-BR");
    return "🔨 Conta banida (" + ate + "). Motivo: " + ban.reason;
  }
  function cleanAdminText(v, max) {
    return String(v == null ? "" : v)
      .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[<>]/g, "")
      .trim().slice(0, max || 300);
  }
  /* Cria o banimento (motivo OBRIGATORIO). Moderador: so
     temporario ate 30 dias. Conta do dono nunca e banida
     (senao ele se tranca fora do proprio jogo). */
  function applyBan(state, sess, target, body) {
    const reason = cleanAdminText(body.reason, 300);
    if (!reason) fail(400, "Motivo do banimento é obrigatório.");
    if (isOwnerProfile(target))
      fail(400, "A conta do dono não pode ser banida.");
    const kind = body.kind === "permanente" ? "permanente" : "temporario";
    if (kind === "permanente" && sess.level !== "dono")
      fail(403, "Moderador só pode banir temporário. Permanente é só o dono.");
    let days = Math.floor(Number(body.days) || 0);
    if (kind === "temporario") {
      if (!(days >= 1)) fail(400, "Ban temporário precisa dos dias (1 ou mais).");
      if (sess.level !== "dono" && days > 30)
        fail(403, "Moderador bane no máximo 30 dias.");
      days = Math.min(days, 3650);
    }
    ensureAdmin(state);
    const now = Date.now();
    /* ban novo substitui o ativo anterior (historico fica) */
    for (const b of state.bans)
      if (b.active && b.playerId === target.id) {
        b.active = false; b.endedAt = now; b.endedBy = sess.name;
        b.endReason = "substituído por novo banimento";
      }
    const ban = { id:adminId("ban"), playerId:target.id,
      playerName:target.name, kind, reason,
      by:sess.name, byLevel:sess.level, at:now,
      until:kind === "permanente" ? null : now + days * 86400000,
      days:kind === "permanente" ? null : days,
      active:true, reportId:body.reportId || null,
      unbannedAt:null, unbannedBy:null, unbanReason:null };
    state.bans.push(ban);
    /* sessao fica mas nao vale nada: authPlayer e o login
       barram banido com o motivo, e o servidor da sala usa a
       sessao pra reconhecer e barrar a entrada em partida */
    logAdmin(state, sess, kind === "permanente" ? "ban-permanente"
      : "ban-temporario", target,
      reason + (kind === "temporario" ? " (" + days + " dias)" : ""));
    return ban;
  }
  function banPublic(b) {
    return { id:b.id, playerId:b.playerId, playerName:b.playerName,
      kind:b.kind, reason:b.reason, by:b.by, byLevel:b.byLevel,
      at:b.at, until:b.until, days:b.days || null,
      active:!!b.active && (b.kind === "permanente" ||
        !b.until || b.until > Date.now()),
      reportId:b.reportId || null,
      unbannedAt:b.unbannedAt || null, unbannedBy:b.unbannedBy || null,
      unbanReason:b.unbanReason || null,
      endedAt:b.endedAt || null, endReason:b.endReason || null };
  }
  /* DENUNCIAS (v14:13): motivos prontos estilo FF (referencia
     de funcionamento, sem logo/assets). Quantidade de denuncia
     NUNCA bane sozinho: so o admin, depois de ver a prova. */
  const REPORT_REASONS = {
    hack:"Hack",
    aimbot:"Aimbot (mira automática)",
    wallhack:"Wallhack (ver pelas paredes)",
    speed:"Speed hack (velocidade ilegal)",
    mira:"Mira suspeita",
    bug:"Abuso de bugs",
    comportamento:"Comportamento inadequado",
    outros:"Outros"
  };
  /* rotulos antigos: denuncia velha no painel continua legivel,
     mas codigo antigo nao e mais aceito em denuncia nova */
  const REPORT_REASONS_OLD = {
    toxico:"Comportamento tóxico",
    ofensas:"Ofensas e palavrões",
    perfil:"Nome ou perfil impróprio"
  };
  function reportReasonLabel(r) {
    return (r && (r.reasonLabel || r.reason)) ||
      REPORT_REASONS[r && r.reasonCode] ||
      REPORT_REASONS_OLD[r && r.reasonCode] || "Outros";
  }
  const REPORT_HACK_REASONS =
    ["hack","aimbot","wallhack","speed","mira"];
  const REPORT_DAY_LIMIT = 5;      /* denuncias por jogador/dia */
  const REPORT_COOLDOWN_MS = 30000;
  /* denunciante com muita denuncia rejeitada = possivel abuso;
     sinaliza pro admin (nunca pune sozinho) */
  function reporterStats(state, fromId) {
    ensureAdmin(state);
    const mine = state.reports.filter((r) => r.fromId === fromId);
    const rejected = mine.filter((r) => r.status === "rejeitada").length;
    const decided = mine.filter((r) =>
      r.status === "resolvida" || r.status === "rejeitada").length;
    return { made:mine.length, rejected, decided,
      flagged:rejected >= 3 && decided > 0 && rejected / decided >= 0.6 };
  }
  function reportPublic(r, state) {
    const from = state ? reporterStats(state, r.fromId) : null;
    return { id:r.id, targetId:r.targetId, targetName:r.targetName,
      fromId:r.fromId, fromName:r.fromName, reason:r.reason,
      reasonCode:r.reasonCode || "outros",
      reasonLabel:reportReasonLabel(r),
      description:r.description || "",
      proof:r.proof || "", status:r.status, at:r.at,
      matchId:r.matchId || null, mode:r.mode || null,
      source:r.source || null, outcome:r.outcome || null,
      alertId:r.alertId || null,
      fromStats:from ? { made:from.made, rejected:from.rejected,
        flagged:from.flagged } : null,
      resolvedAt:r.resolvedAt || null, resolvedBy:r.resolvedBy || null,
      resolution:r.resolution || null, banId:r.banId || null };
  }
  function alertPublic(a) {
    return { id:a.id, at:a.at, playerId:a.playerId,
      playerName:a.playerName, kind:a.kind, severity:a.severity,
      evidence:a.evidence, matchId:a.matchId || null,
      reportId:a.reportId || null,
      status:a.status, reviewedBy:a.reviewedBy || null,
      reviewedAt:a.reviewedAt || null };
  }
  /* ANTI-HACK: heuristica gera ALERTA com evidencia; nunca
     pune sozinho. Dedupe por partida+tipo pra nao floodar. */
  function addAntihackAlert(state, player, kind, severity, evidence, matchId, reportId) {
    if (!player || isOwnerProfile(player)) return null;
    ensureAdmin(state);
    const mid = matchId ? String(matchId).slice(0, 64) : null;
    if (mid && state.antihackAlerts.some((a) =>
        a.playerId === player.id && a.kind === kind && a.matchId === mid))
      return null;
    const alert = { id:adminId("ah"), at:Date.now(),
      playerId:player.id, playerName:player.name, kind,
      severity:severity || "media",
      evidence:cleanAdminText(evidence, 400), matchId:mid,
      reportId:reportId || null,
      status:"pendente", reviewedBy:null, reviewedAt:null };
    state.antihackAlerts.push(alert);
    return alert;
  }
  /* Sinais de uma partida reportada (solo/CS/ranqueada):
     capa demais = mira anormal/aimbot; eliminacao demais ou
     rapido demais = partida suspeita; numero fora do teto do
     jogo = modificacao. So alerta, sem punicao. */
  function analyzeMatchAntihack(state, player, st) {
    if (!player || !st) return;
    const kills = Math.floor(Number(st.kills) || 0);
    const capas = Math.floor(Number(st.capas) || 0);
    const seconds = Math.floor(Number(st.seconds) || 0);
    const dmg = Math.floor(Number(st.dmg) || 0);
    const mode = String(st.mode || "");
    const mid = st.matchId || null;
    if (kills >= 6 && capas >= kills)
      addAntihackAlert(state, player, "aimbot", "alta",
        "100% de capa: " + capas + " capas em " + kills +
        " eliminações numa partida só (" + (mode || "partida") + ").", mid);
    else if (kills >= 8 && capas / kills >= 0.85)
      addAntihackAlert(state, player, "mira-anormal", "media",
        Math.round(capas / kills * 100) + "% de capa: " + capas +
        " capas em " + kills + " eliminações (" +
        (mode || "partida") + ").", mid);
    const killCap = mode === "contra" ? 20 : 12;
    if (kills >= killCap)
      addAntihackAlert(state, player, "partida-suspeita", "alta",
        kills + " eliminações numa partida (" + (mode || "partida") +
        "), perto do máximo possível.", mid);
    if (kills >= 8 && seconds > 0 && seconds < 180)
      addAntihackAlert(state, player, "partida-suspeita", "media",
        kills + " eliminações em só " + seconds +
        " segundos de partida.", mid);
    if (kills >= 3 && dmg > kills * 450)
      addAntihackAlert(state, player, "dano-anormal", "media",
        dmg + " de dano pra " + kills + " eliminações (média " +
        Math.round(dmg / kills) + " por eliminação).", mid);
  }
  function analyzeRawAntihack(state, player, body) {
    /* numero cru acima do teto do jogo = cliente modificado */
    const kills = Number(body && body.kills);
    const capas = Number(body && body.capas);
    if ((Number.isFinite(kills) && kills > 28) ||
        (Number.isFinite(capas) && Number.isFinite(kills) && capas > kills))
      addAntihackAlert(state, player, "modificacao", "alta",
        "Reportou números impossíveis: " + body.kills +
        " eliminações e " + body.capas + " capas.",
        body && body.matchId);
  }
  function adminStats(state) {
    ensureAdmin(state);
    const now = Date.now();
    const players = Object.values(state.players);
    return {
      players:players.length,
      onlineNow:players.filter((p) => p.lastSeen &&
        now - p.lastSeen < 2 * 60 * 1000).length,
      bansActive:state.bans.filter((b) => banPublic(b).active).length,
      bansTotal:state.bans.length,
      reportsPending:state.reports.filter((r) =>
        r.status === "pendente" || r.status === "em-analise").length,
      reportsAnalise:state.reports.filter((r) =>
        r.status === "em-analise").length,
      reportsRejected:state.reports.filter((r) =>
        r.status === "rejeitada").length,
      reportsTotal:state.reports.length,
      alertsPending:state.antihackAlerts.filter((a) => a.status === "pendente").length,
      alertsTotal:state.antihackAlerts.length,
      matches:players.reduce((s, p) =>
        s + ((p.stats && p.stats.matches) || 0), 0),
      kills:players.reduce((s, p) =>
        s + ((p.stats && p.stats.kills) || 0), 0),
      capas:players.reduce((s, p) =>
        s + ((p.stats && p.stats.capas) || 0), 0),
      booyahs:players.reduce((s, p) =>
        s + ((p.stats && p.stats.booyahs) || 0), 0)
    };
  }
  function adminDataPublic(state, sess) {
    ensureAdmin(state);
    const isOwner = sess.level === "dono";
    return {
      level:sess.level, name:sess.name,
      moderatorSet:!!(state.config.moderator &&
        state.config.moderator.hash),
      stats:adminStats(state),
      bans:state.bans.slice(-100).reverse().map(banPublic),
      reports:state.reports.slice(-100).reverse().map((r) => reportPublic(r, state)),
      alerts:state.antihackAlerts.slice(-100).reverse().map(alertPublic),
      adminLog:state.adminLog.slice(-100).reverse(),
      /* historico de conta (e-mail/login) so o dono ve */
      accountChanges:isOwner
        ? state.accountChanges.slice(-100).reverse() : []
    };
  }
  /* Historico completo do jogador pro painel (sem PIN; e-mail
     so pro dono). */
  function playerHistoryPublic(state, p, sess) {
    ensureAdmin(state);
    const hist = matchHistoryPublic(p);
    const deaths = hist.reduce((s, h) => s + (h.deaths || 0), 0) +
      ((p.counterSquad && p.counterSquad.deaths) || 0);
    return {
      id:p.id, name:p.name,
      email:sess.level === "dono" ? (p.email || "") : null,
      createdAt:p.createdAt || null, lastSeen:p.lastSeen || 0,
      level:levelFromXp(p.xp || 0).level, likes:likesOf(p),
      coins:p.coins, gold:p.gold || 0,
      stats:Object.assign({ matches:0, kills:0, capas:0, booyahs:0,
        bestPlace:0 }, p.stats || {}, { deaths }),
      ranked:rankedPublic(p), counterSquad:csPublic(p),
      matchHistory:hist.slice().reverse(),
      reportsAgainst:state.reports.filter((r) => r.targetId === p.id)
        .slice(-30).reverse().map((r) => reportPublic(r, state)),
      reportsMade:state.reports.filter((r) => r.fromId === p.id)
        .slice(-30).reverse().map((r) => reportPublic(r, state)),
      bans:state.bans.filter((b) => b.playerId === p.id)
        .slice(-30).reverse().map(banPublic),
      alerts:state.antihackAlerts.filter((a) => a.playerId === p.id)
        .slice(-30).reverse().map(alertPublic),
      accountChanges:sess.level === "dono"
        ? state.accountChanges.filter((c) => c.playerId === p.id)
            .slice(-30).reverse() : [],
      activeBan:(() => { const b = activeBanOf(state, p);
        return b ? banPublic(b) : null; })()
    };
  }
  function orderPublic(o) {
    return {
      code: o.code, playerName: o.playerName, playerId: o.playerId || null, coins: o.coins,
      diamonds: o.coins,
      priceCents: o.priceCents, status: o.status,
      createdAt: o.createdAt, expiresAt: o.expiresAt, decidedAt: o.decidedAt || null
    };
  }

  const routes = {
    "/api/loja/status": async () => {
      const man = maintenance();
      if (!adapter) return { ok: true, maintenance: true, reason: man, packages: [], items: [], pixReady: false };
      return read((state) => Object.assign(
        { ok: true, maintenance: !!man, reason: man }, catalog(state)));
    },

    "/api/loja/registrar": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "registrar", 10, 10 * 60 * 1000);
      const name = cleanAccountName(body.name);
      const pin = checkPin(body.pin);
      const salt = crypto.randomBytes(16).toString("hex");
      const pinHash = hashPin(pin, salt);
      return mutate((state) => {
        const key = name.toLowerCase();
        if (state.players[key]) fail(409, "Esse nome já tem conta. Toca em ENTRAR.");
        const p = {
          id: state.nextPlayerId++, name, salt, pinHash, email: "",
          coins: 0, gold: 0, items: [],
          influencer: false, nameColor: null, character: "corredor", characters: ["corredor"],
          friends: [], friendReqIn: [], friendReqOut: [], friendInvites: [],
          lastSeen: Date.now(),
          equipped: { skin: null, pants: null, gun: null, guns: {}, title: null, emote: null },
          xp: 0, levelBonusPaidUpTo: 1, matchReports: [], localXpImported: false,
          ranked: { points: RANK_START_POINTS, matches: 0, booyahs: 0, bestPlace: 0, reports: [] }, localRankedImported: false,
          counterSquad: { points: RANK_START_POINTS, matches: 0, wins: 0, losses: 0, draws: 0, kills: 0, deaths: 0, quits: 0, streak: 0, bestStreak: 0, masterSeasons: 0, masterSeason: 0, reports: [], history: [] }, localCsImported: false,
          likes: 0, likeDays: {}, likeMatches: {},
          matchHistory: [], localHistoryImported: false,
          stats: { matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 },
          localStatsImported: false,
          localGoldImported: false,
          createdAt: Date.now(), failCount: 0, lockUntil: 0
        };
        state.players[key] = p;
        deliverMail(state, p); // boas-vindas + avisos pra todos
        const token = newSession(state, key);
        return { ok: true, token, profile: publicProfile(p), catalog: catalog(state) };
      });
    },

    "/api/loja/login": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "login", 30, 10 * 60 * 1000);
      const name = cleanAccountName(body.name);
      const pin = String(body.pin || "");
      return mutate((state) => {
        const key = name.toLowerCase();
        const p = state.players[key];
        if (!p) fail(401, "Nome ou PIN errado.");
        if (p.lockUntil && p.lockUntil > Date.now())
          fail(429, "Conta travada por tentativas erradas. Espera 5 minutos.");
        const got = Buffer.from(hashPin(pin, p.salt), "hex");
        const want = Buffer.from(p.pinHash, "hex");
        if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
          p.failCount = (p.failCount || 0) + 1;
          if (p.failCount >= 5) { p.lockUntil = Date.now() + 5 * 60 * 1000; p.failCount = 0; }
          // grava a tentativa errada mesmo respondendo erro:
          return { __noSave: false, __errorAfterSave: new ShopError(401, "Nome ou PIN errado.") };
        }
        const ban = activeBanOf(state, p);
        if (ban) fail(403, banMessage(ban));
        p.failCount = 0; p.lockUntil = 0; p.lastSeen = Date.now();
        const token = newSession(state, key);
        return { ok: true, token, profile: publicProfile(p), catalog: catalog(state) };
      }).then((r) => {
        if (r && r.__errorAfterSave) throw r.__errorAfterSave;
        return r;
      });
    },

    "/api/loja/me": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const seen = touchSeen(player); // heartbeat leve: status online dos amigos
      const out = { ok: true, profile: publicProfile(player), catalog: catalog(state) };
      return seen ? out : { __noSave: true, value: out };
    }),

    "/api/loja/logout": async (body) => mutate((state) => {
      const h = crypto.createHash("sha256").update(String(body.token || "")).digest("hex");
      delete state.sessions[h];
      return { ok: true };
    }),

    "/api/loja/trocar-nome": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "trocar-nome", 20, 10 * 60 * 1000);
      const name = cleanRenameName(body.name);
      return mutate((state) => {
        const { key: oldKey, player } = authPlayer(state, body.token);
        const newKey = name.toLowerCase();
        if (name === player.name)
          fail(400, "Esse já é o teu nome 😄");
        if (newKey !== oldKey && state.players[newKey])
          fail(409, "Esse nome já está sendo usado por outro jogador. Escolhe outro!");
        // valida tudo ANTES de cobrar; debito de OURO atomico com a troca
        // (diamantes nao sao tocados). Toque duplo: a 2a chamada cai no
        // "esse ja e o teu nome" e nao debita de novo.
        const gold = Math.floor(Number(player.gold) || 0);
        if (gold < RENAME_COST_GOLD)
          fail(402, "Ouro insuficiente: você tem " + gold.toLocaleString("pt-BR") +
            " 🪙 e trocar de nome custa " + RENAME_COST_GOLD.toLocaleString("pt-BR") +
            " 🪙 — ganha ouro jogando (eliminação, BOOYAH, level).");
        player.gold = gold - RENAME_COST_GOLD;
        const oldName = player.name;
        player.name = name;   // ID, PIN, diamantes, itens e level nao mudam
        if (newKey !== oldKey) {
          // a conta e chaveada pelo nome: re-chaveia e aponta sessoes e
          // pedidos pra chave nova (login passa a ser com o nome novo)
          state.players[newKey] = player;
          delete state.players[oldKey];
          for (const sess of Object.values(state.sessions))
            if (sess.player === oldKey) sess.player = newKey;
          for (const o of Object.values(state.orders))
            if (o.player === oldKey) { o.player = newKey; o.playerName = name; }
          for (const list of [state.donations, state.balanceChanges,
                              state.levelChanges, state.badgeChanges,
                              state.nameColorChanges])
            for (const d of list || [])
              if (d.playerId === player.id) d.playerName = name;
        }
        return { ok: true, oldName, costGold: RENAME_COST_GOLD,
                 profile: publicProfile(player), catalog: catalog(state) };
      });
    },

    "/api/loja/pedido": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "pedido", 20, 10 * 60 * 1000);
      return mutate((state) => {
        const now = Date.now();
        expireOrders(state, now);
        const { key, player } = authPlayer(state, body.token);
        const cfg = state.config;
        if (!cfg.pixKey || !cfg.pixName)
          fail(503, "🛠️ Loja em manutenção: o dono ainda não cadastrou o Pix.");
        const pkg = cfg.packages.find((p) => p.id === String(body.packageId || ""));
        if (!pkg) fail(400, "Pacote não encontrado.");
        const pending = Object.values(state.orders)
          .filter((o) => o.player === key && o.status === "aguardando").length;
        if (pending >= 3) fail(409, "Você já tem 3 pedidos esperando. Paga um deles ou espera expirar.");
        let code;
        do {
          code = "ZF";
          for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
        } while (state.orders[code]);
        const order = {
          code, player: key, playerName: player.name, playerId: player.id || null,
          coins: pkg.coins, priceCents: pkg.priceCents,
          status: "aguardando", createdAt: now, expiresAt: now + ORDER_TTL_MS,
          decidedAt: null
        };
        state.orders[code] = order;
        return {
          ok: true,
          order: Object.assign(orderPublic(order), {
            pixKey: cfg.pixKey,
            pixCode: pixCode({
              pixKey: cfg.pixKey, pixName: cfg.pixName, city: cfg.city,
              priceCents: pkg.priceCents, txid: code
            })
          })
        };
      });
    },

    "/api/loja/pedidos": async (body) => mutate((state) => {
      const changed = expireOrders(state, Date.now());
      const { key, player } = authPlayer(state, body.token);
      const mine = Object.values(state.orders)
        .filter((o) => o.player === key)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 20).map(orderPublic);
      const out = { ok: true, orders: mine, profile: publicProfile(player) };
      return changed ? out : { __noSave: true, value: out };
    }),

    "/api/loja/comprar-item": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "comprar", 60, 10 * 60 * 1000);
      return mutate((state) => {
        const { player } = authPlayer(state, body.token);
        const item = ITEM_BY_ID[String(body.itemId || "")];
        if (!item) fail(400, "Item não encontrado.");
        if (item.masterOnly)
          fail(403, "🔒 " + item.name + " não vende: pegue Mestre na ranqueada pra desbloquear pra sempre.");
        normalizeEquipped(player);
        let weapon = item.slot === "gun" ? cleanGunWeapon(body.weapon) : null;
        if (item.slot === "gun" && body.weapon && !weapon)
          fail(400, "Arma inválida.");
        if (item.slot === "gun" && !weapon && item.weapon)
          weapon = item.weapon; /* skin de uma arma: equipa nela */
        const wErr = gunSkinWeaponError(item, weapon);
        if (wErr) fail(400, wErr);
        if (item.deleted && !ownsGunSkin(player, item.id, weapon))
          fail(400, "Essa skin saiu da loja.");
        if (item.slot === "gun" ? ownsGunSkin(player, item.id, weapon)
                                : player.items.includes(item.id))
          return { __noSave: true, value: { ok: true, already: true, profile: publicProfile(player) } };
        const priceD = gunPriceFor(state, item, weapon);
        const priceG = state.config.itemGoldPrices &&
          state.config.itemGoldPrices[item.id] != null
          ? state.config.itemGoldPrices[item.id] : (ITEM_GOLD_PRICE[item.id] || 0);
        let currency = String(body.currency || "").toLowerCase();
        if (currency !== "gold" && currency !== "diamonds")
          currency = priceD > 0 ? "diamonds" : "gold";
        const price = currency === "gold" ? priceG : priceD;
        if (!(price > 0))
          fail(400, currency === "gold"
            ? "Esse item não vende por ouro, só por diamantes."
            : "Esse item não vende por diamantes, só por ouro.");
        const bal = currency === "gold" ? (player.gold || 0) : player.coins;
        if (bal < price)
          fail(402, (currency === "gold" ? "🪙 Ouro" : "💎 Diamantes") +
            " insuficientes: você tem " + bal + " e o item custa " + price + ".");
        if (currency === "gold") player.gold = bal - price;
        else player.coins = bal - price;
        if (item.slot === "gun" && weapon) {
          // compra na aba de uma arma: vale so nela, equipa so nela
          player.items.push(item.id + "@" + weapon);
          player.equipped.guns[weapon] = item.id;
          normalizeEquipped(player);
        } else {
          player.items.push(item.id);
          player.equipped[item.slot] = item.id;
          if (item.slot === "gun") {  // sem arma escolhida: vale em todas
            for (const w of GUN_WEAPONS) player.equipped.guns[w] = item.id;
            normalizeEquipped(player);
          }
        }
        return { ok: true, currency, price, profile: publicProfile(player) };
      });
    },

    "/api/loja/personagem": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      if (!CHARACTERS.includes(String(body.character || "")))
        fail(400, "Personagem inválido.");
      const want = String(body.character);
      const owned = ownedCharacters(player);
      const currency = body.currency === "diamonds" ? "diamonds" : "gold";
      let bought = false, price = 0;
      if (!owned.includes(want)) {
        if (currency === "diamonds") {
          price = characterDiamondPrices(state.config)[want] || 0;
          if ((player.coins || 0) < price)
            fail(402, "💎 Diamantes insuficientes: você tem " + (player.coins || 0) +
                 " e o personagem custa " + price + " diamantes.");
          player.coins = (player.coins || 0) - price; // so diamante
        } else {
          price = characterGoldPrices(state.config)[want] || 0;
          if ((player.gold || 0) < price)
            fail(402, "🪙 Ouro insuficiente: você tem " + (player.gold || 0) +
                 " e o personagem custa " + price + " de ouro. Joga pra ganhar ouro!");
          player.gold = (player.gold || 0) - price; // so ouro
        }
        owned.push(want); bought = true;
      }
      player.characters = owned;
      player.character = want;
      return { ok: true, character: player.character, bought, price,
               currency, profile: publicProfile(player) };
    }),

    /* Comprar OURO com DIAMANTE: debita diamante, credita ouro, atomico.
       Sem caminho de volta (ouro -> diamante continua removido). */
    "/api/loja/comprar-ouro": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "comprar-ouro", 60, 10 * 60 * 1000);
      return mutate((state) => {
        const { player } = authPlayer(state, body.token);
        const pkg = cleanGoldPackages(state.config.goldPackages)
          .find((x) => x.id === String(body.packageId || ""));
        if (!pkg) fail(400, "Pacote de ouro não encontrado.");
        if ((player.coins || 0) < pkg.diamonds)
          fail(402, "💎 Diamantes insuficientes: você tem " + (player.coins || 0) +
               " e o pacote custa " + pkg.diamonds + " diamantes.");
        player.coins = (player.coins || 0) - pkg.diamonds;
        player.gold = (player.gold || 0) + pkg.gold;
        return { ok: true, gold: pkg.gold, diamonds: pkg.diamonds,
                 profile: publicProfile(player), catalog: catalog(state) };
      });
    },

    "/api/loja/equipar": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const slot = String(body.slot || "");
      if (!["skin", "pants", "gun", "title", "emote"].includes(slot)) fail(400, "Item inválido.");
      grantMasterItems(player);
      normalizeEquipped(player);
      const itemId = body.itemId ? String(body.itemId) : null;
      let weapon = slot === "gun" ? cleanGunWeapon(body.weapon) : null;
      if (slot === "gun" && body.weapon && !weapon) fail(400, "Arma inválida.");
      if (itemId) {
        const item = ITEM_BY_ID[itemId];
        if (slot === "gun" && !weapon && item && item.weapon)
          weapon = item.weapon;
        const wErr = slot === "gun" ? gunSkinWeaponError(item, weapon) : null;
        if (wErr) fail(400, wErr);
        const owned = slot === "gun" ? ownsGunSkin(player, itemId, weapon)
                                     : player.items.includes(itemId);
        if (item && item.masterOnly && !hasMaster(player))
          fail(403, "🔒 Pegue Mestre na ranqueada pra desbloquear " + item.name + ".");
        if (!item || item.slot !== slot || !owned)
          fail(400, "Você não tem esse item.");
      }
      if (slot === "gun" && weapon) {
        if (itemId) player.equipped.guns[weapon] = itemId;
        else delete player.equipped.guns[weapon];
        normalizeEquipped(player);
      } else if (slot === "gun") {
        // sem arma: equipa/guarda em todas (comportamento antigo)
        player.equipped.guns = {};
        if (itemId) for (const w of GUN_WEAPONS) player.equipped.guns[w] = itemId;
        normalizeEquipped(player);
      } else player.equipped[slot] = itemId;
      return { ok: true, profile: publicProfile(player) };
    }),

    /* Fim de partida (solo ou trecho online): servidor calcula o XP das
       estatisticas com teto por partida; o id da partida impede creditar
       2x recarregando/repetindo o report. */
    "/api/loja/xp": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "xp", 40, 10 * 60 * 1000);
      const matchId = String(body.matchId || "").trim();
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(matchId))
        fail(400, "Partida inválida.");
      return mutate((state) => {
        const { player } = authPlayer(state, body.token);
        /* so historico (classico online ao sair): sem XP/ouro/stats */
        if (body.historyOnly) {
          pushMatchHistory(player, Object.assign({}, body, { matchId }));
          return { ok: true, historyOnly: true, profile: publicProfile(player) };
        }
        if (player.matchReports.includes(matchId)) {
          const lv = levelFromXp(player.xp || 0);
          return { __noSave: true, value: { ok: true, already: true, xpGained: 0,
            level: lv.level, xp: lv.xp, xpInto: lv.into, xpNext: lv.next,
            maxed: lv.maxed, bonusCoins: 0, bonusGold: 0, goldGained: 0,
            profile: publicProfile(player) } };
        }
        analyzeRawAntihack(state, player, body);
        analyzeMatchAntihack(state, player, body);
        const gained = xpForMatch(body);
        applyMatchStats(player, body);
        /* HISTORICO sem fantasma: trecho online (mode "online") e so XP;
           card do classico nasce 1x no historyOnly ao sair, ranqueada
           nasce no applyRankedResult. Antes o trecho virava card
           "Classico" sem colocacao/dano 0 gravado DEPOIS do BOOYAH. */
        if (body.countMatch && body.mode !== "online")
          pushMatchHistory(player, Object.assign({}, body, { matchId }));
        const goldGained = goldForMatch(body, state.config.goldRewards);
        player.gold = (player.gold || 0) + goldGained;
        player.matchReports.push(matchId);
        if (player.matchReports.length > 60)
          player.matchReports = player.matchReports.slice(-60);
        const r = grantXp(player, gained, state.config.levelRewards);
        return Object.assign({ ok: true, already: false, goldGained }, r,
                             { profile: publicProfile(player) });
      });
    },

    /* Troca de ouro por diamantes REMOVIDA a pedido do dono: ouro e
       so moeda ganha jogando; itens so por diamantes (Pix). */
    "/api/loja/trocar-ouro": async () => {
      fail(410, "A troca de ouro por diamantes foi removida.");
    },

    /* XP jogado sem conta (guardado no celular) entra na conta 1 unica
       vez, com teto e sem pagar bonus dos levels importados. */
    "/api/loja/xp-import": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "xp-import", 10, 10 * 60 * 1000);
      return mutate((state) => {
        const { player } = authPlayer(state, body.token);
        if (player.localXpImported && player.localGoldImported &&
            player.localStatsImported && player.localRankedImported &&
            player.localHistoryImported && player.localCsImported)
          return { __noSave: true, value: { ok: true, already: true,
                                            profile: publicProfile(player) } };
        const amount = player.localXpImported ? 0 : Math.max(0, Math.min(XP_IMPORT_CAP,
          Math.floor(Number(body.xp) || 0)));
        const goldAmount = player.localGoldImported ? 0 : Math.max(0, Math.min(GOLD_IMPORT_CAP,
          Math.floor(Number(body.gold) || 0)));
        player.localXpImported = true;
        player.localGoldImported = true;
        if (!player.localStatsImported) {
          player.localStatsImported = true;
          const st = (body.stats && typeof body.stats === "object") ? body.stats : {};
          const ci = (v, cap) => Math.max(0, Math.min(cap, Math.floor(Number(v) || 0)));
          if (!player.stats) player.stats = { matches: 0, kills: 0, capas: 0, booyahs: 0, bestPlace: 0 };
          player.stats.matches += ci(st.matches, 1000);
          player.stats.kills += ci(st.kills, 5000);
          player.stats.capas += ci(st.capas, 5000);
          player.stats.booyahs += ci(st.booyahs, 1000);
          const bp = ci(st.bestPlace, 11);
          if (bp >= 1 && (!player.stats.bestPlace || bp < player.stats.bestPlace))
            player.stats.bestPlace = bp;
        }
        player.gold = (player.gold || 0) + goldAmount;
        /* pontos de patente jogados sem conta entram 1x, com teto */
        ensureRankedPlayer(player);
        if (!player.localRankedImported) {
          player.localRankedImported = true;
          const localPts = Math.max(RANK_START_POINTS, Math.min(RANK_IMPORT_CAP,
            Math.floor(Number(body.rankedPoints) || RANK_START_POINTS)));
          if (localPts > player.ranked.points) player.ranked.points = localPts;
        }
        /* patente do Contra Squad jogada sem conta entra 1x, com teto */
        ensureCsPlayer(player);
        if (!player.localCsImported) {
          player.localCsImported = true;
          const localCs = Math.max(RANK_START_POINTS,
            Math.min(RANK_IMPORT_CAP,
              Math.floor(Number(body.csPoints) || RANK_START_POINTS)));
          if (localCs > player.counterSquad.points)
            player.counterSquad.points = localCs;
          noteCsPeak(player, state.config.ranked.season);
        }
        /* historico jogado sem conta entra na conta 1x (dedupe) */
        if (!player.localHistoryImported) {
          player.localHistoryImported = true;
          const hist = Array.isArray(body.matchHistory)
            ? body.matchHistory.slice(-30) : [];
          hist.forEach((h) => pushMatchHistory(player, h));
        }
        player.xp = Math.max(0, Math.floor(Number(player.xp) || 0)) + amount;
        const lv = levelFromXp(player.xp).level;
        player.levelBonusPaidUpTo = Math.max(
          Math.floor(Number(player.levelBonusPaidUpTo) || 1), lv);
        return { ok: true, imported: amount, goldImported: goldAmount,
                 profile: publicProfile(player) };
      });
    },

    /* Ranking publico da ranqueada: top jogadores por pontos */
    "/api/loja/ranking": async (body) => read((state) => {
      const list = Object.values(state.players || {})
        .map((p) => ({ id:p.id || null, name:p.name,
                       nameColor:p.nameColor || null,
                       influencer:!!p.influencer,
                       level:levelFromXp(p.xp || 0).level,
                       ranked:rankedPublic(p) }))
        .sort((a, b) => b.ranked.points - a.ranked.points ||
                        b.ranked.booyahs - a.ranked.booyahs ||
                        (a.id || 0) - (b.id || 0))
        .slice(0, 50);
      return { ok:true, season:rankedSeasonPublic(state), ranking:list };
    }),

    /* Resultado do CONTRA SQUAD solo (com bots): conta logada manda
       o placar com tetos de plausibilidade; servidor calcula pontos
       da patente CS + XP/ouro, 1x por matchId. Online quem manda e
       o servidor da sala (applyCsOnline), nao esta rota. */
    "/api/loja/cs-result": async (body, ip) => {
      if (maintenance()) fail(503, "🛠️ Loja em manutenção. Volta daqui a pouco!");
      rateLimit(ip, "cs-result", 40, 10 * 60 * 1000);
      const matchId = String(body.matchId || "").trim();
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(matchId))
        fail(400, "Partida inválida.");
      const ci = (v, a, b) => { const n = Math.floor(Number(v));
        return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
      const sb = ci(body.scoreBlue, 0, 4), sr = ci(body.scoreRed, 0, 4);
      const rounds = ci(body.rounds, 0, 7);
      const seconds = ci(body.seconds, 0, 3600);
      const team = body.team === "red" ? "red" : "blue";
      const myScore = team === "blue" ? sb : sr;
      const foeScore = team === "blue" ? sr : sb;
      /* plausibilidade: primeiro a 4 ou ate 7 rodadas, placar fecha
         com as rodadas e a partida durou o minimo de verdade */
      if (rounds < 1 || sb + sr > rounds || seconds < 20)
        fail(400, "Resultado inválido.");
      if (myScore < 4 && foeScore < 4 && rounds < 7 && !body.draw)
        fail(400, "Resultado inválido.");
      const won = myScore > foeScore;
      const draw = myScore === foeScore;
      return mutate((state) => {
        const { player } = authPlayer(state, body.token);
        const r = applyCsResult(player, {
          matchId, won, draw, quit:false, scoreBlue:sb, scoreRed:sr,
          rounds, team, kills:body.kills, deaths:body.deaths,
          capas:body.capas, dmg:body.dmg, seconds }, state);
        return Object.assign({ ok:true }, r,
          { profile:publicProfile(player) });
      });
    },

    /* Ranking publico do Contra Squad: top por pontos da patente CS */
    "/api/loja/cs-ranking": async (body) => read((state) => {
      const list = Object.values(state.players || {})
        .map((p) => ({ id:p.id || null, name:p.name,
                       nameColor:p.nameColor || null,
                       influencer:!!p.influencer,
                       level:levelFromXp(p.xp || 0).level,
                       counterSquad:csPublic(p) }))
        .sort((a, b) => b.counterSquad.points - a.counterSquad.points ||
                        b.counterSquad.wins - a.counterSquad.wins ||
                        (a.id || 0) - (b.id || 0))
        .slice(0, 50);
      return { ok:true, ranking:list };
    }),

    /* ----- painel do dono ----- */
    "/api/dono/login": async (body, ip) => {
      rateLimit(ip, "dono", 10, 10 * 60 * 1000);
      if (!ownerPassword) fail(503, "Painel não configurado (falta OWNER_PASSWORD no Render).");
      const pw = String(body.password || "");
      const got = Buffer.from(crypto.createHash("sha256").update(pw).digest("hex"));
      const want = Buffer.from(crypto.createHash("sha256").update(ownerPassword).digest("hex"));
      let level = null;
      if (crypto.timingSafeEqual(got, want)) level = "dono";
      else {
        /* moderador: senha propria guardada com hash no banco,
           definida pelo dono na aba Config do painel */
        const mod = await read((state) =>
          (state.config && state.config.moderator) || null)
          .catch(() => null);
        if (mod && mod.hash && mod.salt) {
          const mg = Buffer.from(hashPin(pw, mod.salt), "hex");
          const mw = Buffer.from(mod.hash, "hex");
          if (mg.length === mw.length && crypto.timingSafeEqual(mg, mw))
            level = "moderador";
        }
      }
      if (!level) fail(401, "Senha errada.");
      const token = crypto.randomBytes(32).toString("hex");
      const name = level === "dono" ? "dono" : "moderador";
      ownerSessions.set(token, { exp:Date.now() + OWNER_SESSION_TTL_MS,
        level, name });
      return { ok: true, ownerToken: token, level, name };
    },

    "/api/dono/painel": async (body) => {
      const sess = authOwner(body.ownerToken);
      return mutate((state) => {
        const changed = expireOrders(state, Date.now());
        const all = Object.values(state.orders).sort((a, b) => b.createdAt - a.createdAt);
        const paid = all.filter((o) => o.status === "pago");
        const out = {
          ok: true,
          config: (() => { const c = JSON.parse(JSON.stringify(state.config));
            if (Array.isArray(c.customGunSkins))
              c.customGunSkins = c.customGunSkins.map(publicCustomSkin);
            delete c.moderator; /* hash da senha nunca sai daqui */
            if (sess.level !== "dono") c.pixKey = ""; /* moderador nao ve a chave */
            return c; })(),
          admin: adminDataPublic(state, sess),
          pending: all.filter((o) => o.status === "aguardando").map(orderPublic),
          history: all.slice(0, 60).map(orderPublic),
          players: Object.values(state.players)
            .sort((a, b) => (a.id || 0) - (b.id || 0))
            .map((p) => { normalizeEquipped(p); return { id: p.id || null, name: p.name, influencer: !!p.influencer,
                            equippedGuns: Object.assign({}, p.equipped.guns),
                            equipped: { skin: p.equipped.skin || null, pants: p.equipped.pants || null, gun: p.equipped.gun || null,
                                        title: p.equipped.title || null, emote: p.equipped.emote || null },
                            nameColor: p.nameColor || null, coins: p.coins,
                            email: sess.level === "dono" ? (p.email || "") : null,
                            banned: !!activeBanOf(state, p),
                            stats: Object.assign({ matches:0, kills:0, capas:0,
                              booyahs:0, bestPlace:0 }, p.stats || {}),
                            lastSeen: p.lastSeen || 0,
                            diamonds: p.coins, gold: p.gold || 0, items: p.items.length,
                            itemsList: (p.items || []).slice(),
                            character: cleanCharacter(p.character),
                            characters: ownedCharacters(p),
                            likes: likesOf(p),
                            level: levelFromXp(p.xp || 0).level, xp: Math.floor(Number(p.xp) || 0), ranked: rankedPublic(p), counterSquad: csPublic(p),
                            createdAt: p.createdAt }; }),
          levelChanges: (state.levelChanges || []).slice(-30).reverse()
            .map((d) => ({ playerId: d.playerId, playerName: d.playerName,
                           from: d.from, to: d.to, createdAt: d.createdAt })),
          balanceChanges: (state.balanceChanges || []).slice(-30).reverse()
            .map((d) => ({ playerId: d.playerId, playerName: d.playerName,
                           currency: d.currency, from: d.from, to: d.to, createdAt: d.createdAt })),
          badgeChanges: (state.badgeChanges || []).slice(-30).reverse()
            .map((d) => ({ playerId: d.playerId, playerName: d.playerName,
                           on: !!d.on, createdAt: d.createdAt })),
          nameColorChanges: (state.nameColorChanges || []).slice(-30).reverse()
            .map((d) => ({ playerId: d.playerId, playerName: d.playerName,
                           color: d.color || null, createdAt: d.createdAt })),
          mailSent: mailSentPublic(state),
          donations: (state.donations || []).slice(-30).reverse()
            .map((d) => ({ playerId: d.playerId, playerName: d.playerName, coins: d.coins,
                           amount: d.amount != null ? d.amount : d.coins,
                           currency: d.currency || "diamonds", createdAt: d.createdAt })),
          totals: {
            sales: paid.length,
            revenueCents: paid.reduce((s, o) => s + o.priceCents, 0),
            coinsSold: paid.reduce((s, o) => s + o.coins, 0),
            diamondsSold: paid.reduce((s, o) => s + o.coins, 0),
            players: Object.keys(state.players).length
          },
          items: allItems(state).map((i) => ({ id: i.id, name: i.name, icon: i.icon, slot: i.slot,
            rarity: i.rarity || null, attrs: attrsForItem(i),
            weapon: i.weapon || null, design: i.design || null,
            legacy: i.slot === "gun" && !i.weapon,
            custom: !!i.custom, deleted: !!i.deleted, masterOnly: !!i.masterOnly,
            color: i.color, glow: i.glow != null ? i.glow : null,
            bullet: i.bullet != null ? i.bullet : null,
            priceDiamonds: i.masterOnly ? 0 : state.config.itemPrices[i.id],
            priceByWeapon: i.slot === "gun" ? Object.fromEntries(
              (i.weapon ? [i.weapon] : GUN_WEAPONS)
                .map((w) => [w, gunPriceFor(state, i, w)])) : null,
            priceGold: i.masterOnly ? 0
              : state.config.itemGoldPrices ? state.config.itemGoldPrices[i.id] : 0 }))
        };
        return changed ? out : { __noSave: true, value: out };
      });
    },

    "/api/dono/confirmar": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        expireOrders(state, Date.now());
        const o = state.orders[String(body.code || "").toUpperCase()];
        if (!o) fail(404, "Pedido não encontrado.");
        if (o.status === "pago")
          return { __noSave: true, value: { ok: true, already: true, order: orderPublic(o) } };
        if (o.status === "recusado") fail(409, "Esse pedido foi recusado.");
        const p = state.players[o.player];
        if (!p) fail(404, "Jogador do pedido não existe mais.");
        o.status = "pago";
        o.decidedAt = Date.now();
        p.coins += o.coins; // uma unica vez: status muda na mesma gravacao atomica
        sendMail(p, { kind:"pix", dedupe:"pix-pago-" + o.code,
          title:"✅ Compra Pix confirmada!",
          body:"Teu Pix caiu e " + o.coins.toLocaleString("pt-BR") +
            " 💎 diamantes já entraram na tua conta (pedido " + o.code +
            "). Obrigado por apoiar o Zona de Fogo 3D! 🔥" });
        return { ok: true, order: orderPublic(o), playerCoins: p.coins,
                 playerDiamonds: p.coins };
      });
    },

    "/api/dono/recusar": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const o = state.orders[String(body.code || "").toUpperCase()];
        if (!o) fail(404, "Pedido não encontrado.");
        if (o.status === "pago") fail(409, "Pedido já pago, não dá pra recusar.");
        const wasRefused = o.status === "recusado";
        o.status = "recusado";
        o.decidedAt = Date.now();
        if (!wasRefused && state.players[o.player])
          sendMail(state.players[o.player], { kind:"pix",
            dedupe:"pix-recusado-" + o.code,
            title:"❌ Compra Pix recusada",
            body:"Teu pedido " + o.code + " de " +
              o.coins.toLocaleString("pt-BR") +
              " 💎 diamantes foi recusado (o Pix não foi confirmado). " +
              "Se tu pagou de verdade, fala com o dono do jogo." });
        return { ok: true, order: orderPublic(o) };
      });
    },

    "/api/dono/config": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const cfg = state.config;
        const pixKey = String(body.pixKey == null ? cfg.pixKey : body.pixKey).trim();
        if (pixKey && (pixKey.length > 77 || /\s/.test(pixKey)))
          fail(400, "Chave Pix inválida (sem espaços, até 77 caracteres).");
        cfg.pixKey = pixKey;
        cfg.pixName = String(body.pixName == null ? cfg.pixName : body.pixName).trim().slice(0, 60);
        cfg.city = String(body.city == null ? cfg.city : body.city).trim().slice(0, 30) || "SAO PAULO";
        if (Array.isArray(body.packages)) {
          if (body.packages.length < 1 || body.packages.length > 8)
            fail(400, "Deixe de 1 a 8 pacotes.");
          cfg.packages = body.packages.map((p, i) => {
            const coins = Math.round(Number(p.diamonds != null ? p.diamonds : p.coins));
            const priceCents = Math.round(Number(p.priceCents));
            if (!(coins >= 1 && coins <= 1000000)) fail(400, "Diamantes do pacote inválidos.");
            if (!(priceCents >= 1 && priceCents <= 1000000)) fail(400, "Preço do pacote inválido.");
            return { id: "p" + (i + 1) + "_" + coins, coins, priceCents };
          });
        }
        if (Array.isArray(body.goldPackages)) {
          if (body.goldPackages.length < 1 || body.goldPackages.length > 8)
            fail(400, "Deixe de 1 a 8 pacotes de ouro.");
          for (const p of body.goldPackages) {
            const g = Math.round(Number(p && p.gold)), d = Math.round(Number(p && p.diamonds));
            if (!(g>=1 && g<=1000000)) fail(400, "Ouro do pacote inválido.");
            if (!(d>=1 && d<=1000000)) fail(400, "Diamantes do pacote de ouro inválidos.");
          }
          cfg.goldPackages = cleanGoldPackages(body.goldPackages);
        }
        if (body.levelRewards && typeof body.levelRewards === "object") {
          for (const k of Object.keys(LEVEL_REWARDS_DEFAULT)) {
            if (body.levelRewards[k] == null) continue;
            const v = Math.round(Number(body.levelRewards[k]));
            if (!Number.isFinite(v) || v < 0 || v > 100000)
              fail(400, "Recompensa de level inválida (0 a 100.000 de ouro).");
          }
          cfg.levelRewards = cleanLevelRewards(
            Object.assign({}, cfg.levelRewards, body.levelRewards));
        }
        if (body.goldRewards && typeof body.goldRewards === "object") {
          for (const k of Object.keys(GOLD_REWARDS_DEFAULT)) {
            if (body.goldRewards[k] == null) continue;
            const v = Math.round(Number(body.goldRewards[k]));
            if (!Number.isFinite(v) || v < 0 || v > 100000)
              fail(400, "Recompensa de ouro inválida (0 a 100.000).");
          }
          cfg.goldRewards = cleanGoldRewards(
            Object.assign({}, cfg.goldRewards, body.goldRewards));
        }
        if (body.itemPrices && typeof body.itemPrices === "object") {
          for (const item of allItems(state)) {
            if (item.masterOnly) { cfg.itemPrices[item.id] = 0; continue; }
            if (body.itemPrices[item.id] != null) {
              const price = Math.round(Number(body.itemPrices[item.id]));
              if (!(price >= 0 && price <= 1000000)) fail(400, "Preço de item inválido.");
              cfg.itemPrices[item.id] = price;
            }
            // preco so de uma arma: "skinId@arma" (override do preco base);
            // vale mesmo se o painel mandou so o preco daquela arma
            if (item.slot === "gun") for (const w of GUN_WEAPONS) {
              const key = item.id + "@" + w;
              if (body.itemPrices[key] == null) continue;
              const pw = Math.round(Number(body.itemPrices[key]));
              if (!(pw >= 0 && pw <= 1000000)) fail(400, "Preço de item inválido.");
              cfg.itemPrices[key] = pw;
            }
          }
        }
        if (body.characterDiamondPrices && typeof body.characterDiamondPrices === "object") {
          for (const id of CHARACTERS) {
            if (body.characterDiamondPrices[id] == null) continue;
            const v = Math.round(Number(body.characterDiamondPrices[id]));
            if (!Number.isFinite(v) || v < 0 || v > 1000000)
              fail(400, "Preço de personagem inválido (0 a 1.000.000 de diamantes).");
          }
          cfg.characterDiamondPrices = characterDiamondPrices(
            { characterDiamondPrices: Object.assign({},
              cfg.characterDiamondPrices, body.characterDiamondPrices) });
        }
        if (body.characterGoldPrices && typeof body.characterGoldPrices === "object") {
          for (const id of CHARACTERS) {
            if (body.characterGoldPrices[id] == null) continue;
            const v = Math.round(Number(body.characterGoldPrices[id]));
            if (!Number.isFinite(v) || v < 0 || v > 1000000)
              fail(400, "Preço de personagem inválido (0 a 1.000.000 de ouro).");
          }
          cfg.characterGoldPrices = characterGoldPrices(
            { characterGoldPrices: Object.assign({},
              cfg.characterGoldPrices, body.characterGoldPrices) });
        }
        if (body.ranked && typeof body.ranked === "object") {
          if (!cfg.ranked || typeof cfg.ranked !== "object") cfg.ranked = {};
          if (body.ranked.rewards && typeof body.ranked.rewards === "object") {
            for (const k of Object.keys(RANK_REWARDS_DEFAULT)) {
              if (body.ranked.rewards[k] == null) continue;
              const v = Math.round(Number(body.ranked.rewards[k]));
              if (!Number.isFinite(v) || v < 0 || v > 1000000)
                fail(400, "Recompensa da ranqueada inválida (0 a 1.000.000 de ouro).");
            }
            cfg.ranked.rewards = cleanRankRewards(
              Object.assign({}, cfg.ranked.rewards, body.ranked.rewards));
          }
          if (body.ranked.seasonDays != null) {
            const d = Math.floor(Number(body.ranked.seasonDays));
            if (!Number.isFinite(d) || d < 1 || d > 365)
              fail(400, "Temporada precisa ter de 1 a 365 dias.");
            cfg.ranked.seasonDays = d;
          }
          cleanRankedConfig(state);
        }
        delete cfg.goldExchange;
        return { ok: true, config: JSON.parse(JSON.stringify(cfg)) };
      });
    },


    "/api/dono/skin-arma": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        if (!Array.isArray(state.config.customGunSkins))
          state.config.customGunSkins = [];
        const list = state.config.customGunSkins;
        const action = String(body.action || "create");
        if (action === "delete") {
          const it = list.find((i) => i.id === String(body.id || ""));
          if (!it) fail(404, "Skin não encontrada.");
          it.deleted = true;   // sai da loja; quem comprou mantem
          it.updatedAt = Date.now();
          syncCustomSkins(state);
          return { ok: true, item: publicCustomSkin(it),
            customGunSkins: list.map(publicCustomSkin) };
        }
        if (action === "edit") {
          const it = list.find((i) => i.id === String(body.id || ""));
          if (!it) fail(404, "Skin não encontrada.");
          Object.assign(it, cleanCustomGunSkin(body, it));
          if (body.deleted != null) it.deleted = !!body.deleted;
          it.updatedAt = Date.now();
          state.config.itemPrices[it.id] = it.price;
          syncCustomSkins(state);
          return { ok: true, item: publicCustomSkin(it),
            customGunSkins: list.map(publicCustomSkin) };
        }
        if (list.filter((i) => !i.deleted).length >= 200)
          fail(400, "Limite de 200 skins criadas. Apaga alguma primeiro.");
        const clean = cleanCustomGunSkin(body, null);
        const it = Object.assign({
          id: "custom_" + clean.weapon + "_" +
              crypto.randomBytes(4).toString("hex"),
          slot: "gun", custom: true, deleted: false,
          createdAt: Date.now(), updatedAt: Date.now()
        }, clean);
        list.push(it);
        state.config.itemPrices[it.id] = it.price;
        if (!state.config.itemGoldPrices) state.config.itemGoldPrices = {};
        state.config.itemGoldPrices[it.id] = 0;
        syncCustomSkins(state);
        return { ok: true, item: publicCustomSkin(it),
            customGunSkins: list.map(publicCustomSkin) };
      });
    },

    "/api/dono/saldo": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const raw = String(body.query != null ? body.query : (body.name || "")).trim();
        const digits = raw.replace(/[^0-9]/g, "");
        let p = null;
        if (digits && /^\D*\d+\D*$/.test(raw) && Number(digits) >= 100001)
          p = Object.values(state.players).find((x) => x.id === Number(digits)) || null;
        if (!p && raw) p = state.players[raw.toLowerCase()] || null;
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        const currency = String(body.currency || "diamonds").toLowerCase() === "gold"
          ? "gold" : "diamonds";
        const from = currency === "gold" ? (p.gold || 0) : p.coins;
        let to;
        if (String(body.mode || "delta") === "set") {
          to = Math.round(Number(body.value != null ? body.value : body.amount));
          if (!Number.isFinite(to) || to < 0 || to > 10000000)
            fail(400, "Saldo inválido (0 a 10.000.000).");
        } else {
          const delta = Math.round(Number(body.delta));
          if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1000000)
            fail(400, "Valor inválido.");
          to = from + delta;
          if (to < 0) fail(400, "Saldo ficaria negativo.");
        }
        if (currency === "gold") p.gold = to; else p.coins = to;
        const change = { playerId: p.id || null, playerName: p.name,
                         currency, from, to, createdAt: Date.now() };
        state.balanceChanges.push(change);
        if (state.balanceChanges.length > 300)
          state.balanceChanges = state.balanceChanges.slice(-300);
        return { ok: true, id: p.id || null, name: p.name, currency, from, to,
                 coins: p.coins, diamonds: p.coins, gold: p.gold || 0, change };
      });
    },

    /* doar diamantes/ouro pra um jogador (busca por ID ou nome), credita 1 vez
       na mesma gravacao atomica e fica registrado no historico */
    "/api/dono/doar": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const amount = Math.round(Number(body.amount != null ? body.amount : body.coins));
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000)
          fail(400, "Quantidade inválida: coloca um número maior que zero.");
        const raw = String(body.query != null ? body.query
          : (body.playerId != null ? body.playerId : (body.name || ""))).trim();
        const digits = raw.replace(/[^0-9]/g, "");
        let p = null;
        if (digits && /^\D*\d+\D*$/.test(raw) && Number(digits) >= 100001)
          p = Object.values(state.players).find((x) => x.id === Number(digits)) || null;
        if (!p && raw) p = state.players[raw.toLowerCase()] || null;
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        const currency = String(body.currency || "diamonds").toLowerCase() === "gold"
          ? "gold" : "diamonds";
        if (currency === "gold") p.gold = (p.gold || 0) + amount;
        else p.coins += amount;
        sendMail(p, { kind:"presente",
          title:"🎁 Presente do dono!",
          body:"O dono te mandou " + amount.toLocaleString("pt-BR") +
            (currency === "gold" ? " 🪙 de ouro" : " 💎 diamantes") +
            " — já caiu na tua conta. Aproveita! 🔥" });
        const donation = { playerId: p.id || null, playerName: p.name,
                           coins: amount, amount, currency, createdAt: Date.now() };
        state.donations.push(donation);
        state.balanceChanges.push({ playerId: p.id || null, playerName: p.name,
          currency, from: (currency === "gold" ? p.gold : p.coins) - amount,
          to: currency === "gold" ? p.gold : p.coins, createdAt: Date.now() });
        if (state.donations.length > 200)
          state.donations = state.donations.slice(-200);
        return { ok: true, donation, id: p.id || null, name: p.name, currency,
                 coins: p.coins, diamonds: p.coins, gold: p.gold || 0 };
      });
    },

    /* dono ajusta o level de um jogador (1..100): XP vai pro inicio do
       level escolhido, sem pagar bonus dos levels pulados */
    "/api/dono/level": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const raw = String(body.query != null ? body.query
          : (body.playerId != null ? body.playerId : (body.name || ""))).trim();
        const digits = raw.replace(/[^0-9]/g, "");
        let p = null;
        if (digits && /^\D*\d+\D*$/.test(raw) && Number(digits) >= 100001)
          p = Object.values(state.players).find((x) => x.id === Number(digits)) || null;
        if (!p && raw) p = state.players[raw.toLowerCase()] || null;
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        const level = Math.floor(Number(body.level));
        if (!Number.isFinite(level) || level < 1 || level > LEVEL_MAX)
          fail(400, "Level precisa ser de 1 a " + LEVEL_MAX + ".");
        const from = levelFromXp(p.xp || 0).level;
        p.xp = xpThreshold(level);
        p.levelBonusPaidUpTo = Math.max(
          Math.floor(Number(p.levelBonusPaidUpTo) || 1), level);
        const change = { playerId: p.id || null, playerName: p.name,
                         from, to: level, createdAt: Date.now() };
        state.levelChanges.push(change);
        if (state.levelChanges.length > 200)
          state.levelChanges = state.levelChanges.slice(-200);
        return { ok: true, id: p.id || null, name: p.name,
                 from, level, xp: p.xp, coins: p.coins, diamonds: p.coins,
                 gold: p.gold || 0, change };
      });
    },

    /* simbolo de influenciador: SO o dono coloca/tira (nao vende na loja,
       jogador nao consegue sozinho). Busca por ID ou nome. */
    "/api/dono/influenciador": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const raw = String(body.query != null ? body.query
          : (body.playerId != null ? body.playerId : (body.name || ""))).trim();
        const digits = raw.replace(/[^0-9]/g, "");
        let p = null;
        if (digits && /^\D*\d+\D*$/.test(raw) && Number(digits) >= 100001)
          p = Object.values(state.players).find((x) => x.id === Number(digits)) || null;
        if (!p && raw) p = state.players[raw.toLowerCase()] || null;
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        const on = body.on === true || body.on === 1 || body.on === "1" ||
                   body.on === "true";
        p.influencer = on;
        const change = { playerId: p.id || null, playerName: p.name,
                         on, createdAt: Date.now() };
        if (!Array.isArray(state.badgeChanges)) state.badgeChanges = [];
        state.badgeChanges.push(change);
        if (state.badgeChanges.length > 200)
          state.badgeChanges = state.badgeChanges.slice(-200);
        return { ok: true, id: p.id || null, name: p.name, influencer: on, change };
      });
    },

    /* cor do nome: SO o dono troca pelo painel (secao do influenciador),
       funciona com ou sem o simbolo. Busca por ID ou nome. */
    "/api/dono/cor-nome": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      const color = cleanNameColor(body.color);
      return mutate((state) => {
        const p = findPlayerByQuery(state, body);
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        p.nameColor = color;
        const change = { playerId: p.id || null, playerName: p.name,
                         color, createdAt: Date.now() };
        if (!Array.isArray(state.nameColorChanges)) state.nameColorChanges = [];
        state.nameColorChanges.push(change);
        if (state.nameColorChanges.length > 200)
          state.nameColorChanges = state.nameColorChanges.slice(-200);
        return { ok: true, id: p.id || null, name: p.name,
                 nameColor: color, influencer: !!p.influencer, change };
      });
    },

    /* Ranqueada no painel: definir pontos de um jogador */
    "/api/dono/ranked-pontos": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const p = findPlayerByQuery(state, body);
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
        const points = Math.floor(Number(body.points));
        if (!Number.isFinite(points) || points < RANK_START_POINTS || points > 99999)
          fail(400, "Pontos precisam ser de 1000 a 99999.");
        ensureRankedPlayer(p);
        const from = p.ranked.points;
        p.ranked.points = points;
        noteRankPeak(p, state.config.ranked.season);
        /* dono pode ajustar o contador na mao (total de temporadas) */
        for (const k of ["masterSeasons", "heroSeasons"]) {
          if (body[k] == null || body[k] === "") continue;
          const v = Math.floor(Number(body[k]));
          if (!Number.isFinite(v) || v < 0 || v > 999)
            fail(400, "Contador precisa ser de 0 a 999.");
          p.ranked[k] = v;
          /* total dado pelo dono ja inclui a temporada atual */
          if (k === "masterSeasons" && points >= 3600)
            p.ranked.masterSeason = state.config.ranked.season;
          if (k === "heroSeasons" && points >= 3200)
            p.ranked.heroSeason = state.config.ranked.season;
        }
        grantMasterItems(p);
        const change = { type:"points", playerId:p.id || null,
          playerName:p.name, from, to:points, createdAt:Date.now() };
        state.rankedChanges.push(change);
        if (state.rankedChanges.length > 200)
          state.rankedChanges = state.rankedChanges.slice(-200);
        return { ok:true, id:p.id || null, name:p.name, from,
                 points, ranked:rankedPublic(p), change };
      });
    },

    /* Ranqueada no painel: reiniciar temporada (paga recompensa da
       patente em ouro, zera pontos pra 1000 e comeca a proxima) */
    "/api/dono/ranked-temporada": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        cleanRankedConfig(state);
        const out = rolloverRankedSeason(state, Date.now(), true);
        return Object.assign({ ok:true }, out,
          { ranked:rankedSeasonPublic(state) });
      });
    },

    /* ===== CORREIO estilo FF: lista/ler/apagar/coletar ===== */
    "/api/correio/lista": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const changed = deliverMail(state, player);
      const out = { ok:true,
        mail:(player.mail || []).slice().sort((a, b) => b.at - a.at)
          .map(mailPublic),
        unread:mailUnread(player), profile:publicProfile(player) };
      return changed ? out : { __noSave:true, value:out };
    }),
    "/api/correio/ler": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const m = (player.mail || []).find((x) => x.id === String(body.id || ""));
      if (!m) fail(404, "Mensagem não encontrada.");
      const changed = !m.read; m.read = true;
      mailTrack(state, player, m, "read");
      const out = { ok:true, mail:mailPublic(m),
                    unread:mailUnread(player), profile:publicProfile(player) };
      return changed ? out : { __noSave:true, value:out };
    }),
    /* apagar definitivo: sai da conta/banco e o dedupe fica em
       mailSeen, entao broadcast/automatica apagada NAO volta.
       Recompensa pendente valida so apaga com confirmacao. */
    "/api/correio/apagar": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const m = (player.mail || []).find((x) => x.id === String(body.id || ""));
      if (!m) fail(404, "Mensagem não encontrada.");
      if (m.reward && !m.claimed && !mailExpired(m) && body.confirm !== true)
        fail(409, "Essa mensagem tem recompensa pendente. Confirma pra apagar mesmo assim.");
      markMailSeen(player, m.dedupe);
      player.mail = (player.mail || []).filter((x) => x.id !== m.id);
      return { ok:true, deleted:m.id,
               mail:player.mail.slice().sort((a, b) => b.at - a.at)
                 .map(mailPublic),
               unread:mailUnread(player), profile:publicProfile(player) };
    }),
    "/api/correio/coletar": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const m = (player.mail || []).find((x) => x.id === String(body.id || ""));
      if (!m) fail(404, "Mensagem não encontrada.");
      if (!m.reward) fail(400, "Essa mensagem não tem recompensa.");
      if (m.claimed)
        return { __noSave:true, value:{ ok:true, already:true,
          mail:mailPublic(m), unread:mailUnread(player),
          profile:publicProfile(player) } };
      const { note, got } = claimMailReward(state, player, m);
      mailTrack(state, player, m, "claimed");
      return { ok:true, already:false, note, got, mail:mailPublic(m),
               unread:mailUnread(player), profile:publicProfile(player) };
    }),
    /* RECEBER TUDO: coleta todas as recompensas pendentes (sem
       duplicar; expirada fica de fora) numa gravacao so */
    "/api/correio/receber-tudo": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      let count = 0, gold = 0, diamonds = 0; const items = [];
      for (const m of player.mail || []) {
        if (!m.reward || m.claimed || mailExpired(m)) continue;
        const { got } = claimMailReward(state, player, m);
        mailTrack(state, player, m, "claimed");
        count++; gold += got.gold || 0; diamonds += got.diamonds || 0;
        if (got.itemName) items.push(got.itemName);
        if (got.characterName) items.push(got.characterName);
      }
      const out = { ok:true, count, gold, diamonds, items,
        mail:(player.mail || []).slice().sort((a, b) => b.at - a.at)
          .map(mailPublic),
        unread:mailUnread(player), profile:publicProfile(player) };
      return count ? out : { __noSave:true, value:out };
    }),
    /* apagar lidas/antigas: sai lida sem recompensa pendente e
       expirada; recompensa pendente valida NUNCA apaga aqui */
    "/api/correio/apagar-lidas": async (body) => mutate((state) => {
      const { player } = authPlayer(state, body.token);
      const before = (player.mail || []).length;
      mailSeen(player); /* dedupe das que sairem fica: nao voltam */
      player.mail = (player.mail || []).filter((m) =>
        !mailExpired(m) && !(m.read && (!m.reward || m.claimed)));
      const removed = before - player.mail.length;
      const out = { ok:true, removed,
        mail:player.mail.slice().sort((a, b) => b.at - a.at).map(mailPublic),
        unread:mailUnread(player), profile:publicProfile(player) };
      return removed ? out : { __noSave:true, value:out };
    }),
    /* dono envia correio: todos (broadcast, conta nova tambem recebe)
       ou um jogador por ID/nome, com recompensa opcional */
    "/api/dono/correio": async (body) => {
      authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const title = cleanMailText(body.title, 80);
        const text = cleanMailText(body.body, 600);
        if (!title) fail(400, "Coloca um título pra mensagem.");
        if (!text) fail(400, "Coloca o texto da mensagem.");
        const reward = cleanMailReward(state, body);
        const kind = MAIL_KINDS.includes(String(body.kind || ""))
          ? String(body.kind) : "comunicado";
        const days = Math.max(0, Math.min(365,
          Math.floor(Number(body.expiresDays) || 0)));
        let expiresAt = days ? Date.now() + days * 24 * 3600 * 1000 : null;
        const expRaw = Number(body.expiresAt);
        if (Number.isFinite(expRaw) && expRaw > 0)
          expiresAt = Math.min(expRaw, Date.now() + 365 * 24 * 3600 * 1000);
        let sent = 0, target = "todos", broadcastId = null, mailId = null;
        if (String(body.target || "todos") === "todos") {
          const b = { id:"b" + Date.now().toString(36) +
                        crypto.randomBytes(3).toString("hex"),
                      kind, title, body:text, at:Date.now(), reward, expiresAt };
          broadcastId = b.id;
          state.mailBroadcasts.push(b);
          if (state.mailBroadcasts.length > 20)
            state.mailBroadcasts = state.mailBroadcasts.slice(-20);
          for (const p of Object.values(state.players))
            if (sendMail(p, { kind, title, body:text, at:b.at, reward,
                              expiresAt,
                              dedupe:"broadcast:" + b.id })) sent++;
        } else {
          const p = findPlayerByQuery(state, body);
          if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome.");
          target = p.name + " (ID " + (p.id || "?") + ")";
          mailId = sendMail(p, { kind, title, body:text, reward, expiresAt }) || null;
          if (mailId) sent = 1;
        }
        const recipients = [];
        for (const p of Object.values(state.players))
          for (const x of p.mail || [])
            if ((broadcastId && x.dedupe === "broadcast:" + broadcastId) ||
                (mailId && x.id === mailId))
              recipients.push({ id:p.id || null, name:p.name,
                                read:false, claimed:false });
        state.mailSent.push({ title, body:text, kind, target, sent, reward,
                              expiresAt, broadcastId, mailId, recipients,
                              createdAt:Date.now() });
        if (state.mailSent.length > 100)
          state.mailSent = state.mailSent.slice(-100);
        return { ok:true, sent, target, mailSent:mailSentPublic(state) };
      });
    },

    /* ===== AMIGOS estilo FF (por ID: trocar nome nao perde amizade) ===== */
    "/api/amigos/lista": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const now = Date.now();
      me.friendInvites = (me.friendInvites || [])
        .filter((i) => now - (i.at || 0) < 30 * 60 * 1000);
      const cards = (ids) => (ids || [])
        .map((id) => playerById(state, id)).filter(Boolean)
        .map((p) => friendCard(state, p, me));
      return {
        ok: true,
        friends: cards(me.friends),
        requestsIn: cards(me.friendReqIn),
        requestsOut: cards(me.friendReqOut),
        invites: me.friendInvites.map((i) => {
          const from = playerById(state, i.fromId);
          return { fromId: i.fromId, code: i.code, at: i.at,
                   kind: i.kind === "equipe" ? "equipe" : "sala",
                   from: from ? friendCard(state, from, me) : null };
        }).filter((i) => i.from),
        profile: publicProfile(me)
      };
    }),

    "/api/amigos/buscar": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const p = findPlayerByQuery(state, body);
      if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
      return { ok: true, player: friendCard(state, p, me) };
    }),

    "/api/amigos/pedir": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const p = findPlayerByQuery(state, body);
      if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
      if (p.id === me.id) fail(400, "Você não pode adicionar você mesmo 😄");
      if ((me.friends || []).includes(p.id))
        fail(409, p.name + " já é teu amigo 👥");
      if ((me.friendReqOut || []).includes(p.id))
        fail(409, "Pedido já enviado pra " + p.name + ". Espera ele aceitar!");
      if ((me.friends || []).length >= 100)
        fail(409, "Lista de amigos cheia (máximo 100).");
      /* ele ja te mandou pedido: aceitar direto, vira amigo dos dois */
      if ((me.friendReqIn || []).includes(p.id)) {
        me.friendReqIn = me.friendReqIn.filter((id) => id !== p.id);
        p.friendReqOut = (p.friendReqOut || []).filter((id) => id !== me.id);
        if (!me.friends.includes(p.id)) me.friends.push(p.id);
        if (!(p.friends || []).includes(me.id)) (p.friends = p.friends || []).push(me.id);
        return { ok: true, accepted: true, player: friendCard(state, p, me),
                 profile: publicProfile(me) };
      }
      if ((me.friendReqOut || []).length >= 50)
        fail(409, "Muitos pedidos enviados esperando. Cancela algum primeiro.");
      me.friendReqOut.push(p.id);
      if (!(p.friendReqIn || []).includes(me.id))
        (p.friendReqIn = p.friendReqIn || []).push(me.id);
      return { ok: true, accepted: false, player: friendCard(state, p, me),
               profile: publicProfile(me) };
    }),

    "/api/amigos/responder": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const p = playerById(state, body.playerId);
      if (!p || !(me.friendReqIn || []).includes(p.id))
        fail(404, "Esse pedido de amizade não existe mais.");
      me.friendReqIn = me.friendReqIn.filter((id) => id !== p.id);
      p.friendReqOut = (p.friendReqOut || []).filter((id) => id !== me.id);
      const accept = body.accept === true || body.accept === 1 ||
                     body.accept === "1" || body.accept === "true";
      if (accept) {
        if ((me.friends || []).length >= 100)
          fail(409, "Lista de amigos cheia (máximo 100).");
        if (!me.friends.includes(p.id)) me.friends.push(p.id);
        if (!(p.friends || []).includes(me.id)) (p.friends = p.friends || []).push(me.id);
      }
      return { ok: true, accepted: accept, player: friendCard(state, p, me),
               profile: publicProfile(me) };
    }),

    "/api/amigos/cancelar": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      const p = playerById(state, body.playerId);
      if (!p || !(me.friendReqOut || []).includes(p.id))
        fail(404, "Esse pedido enviado não existe mais.");
      me.friendReqOut = me.friendReqOut.filter((id) => id !== p.id);
      p.friendReqIn = (p.friendReqIn || []).filter((id) => id !== me.id);
      return { ok: true, player: friendCard(state, p, me),
               profile: publicProfile(me) };
    }),

    "/api/amigos/remover": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      const p = playerById(state, body.playerId);
      if (!p || !(me.friends || []).includes(p.id))
        fail(404, "Esse jogador não está na tua lista de amigos.");
      me.friends = me.friends.filter((id) => id !== p.id);
      p.friends = (p.friends || []).filter((id) => id !== me.id);
      return { ok: true, player: friendCard(state, p, me),
               profile: publicProfile(me) };
    }),

    /* convite pra sala: guardado na conta do amigo (vale 30 min); ele ve
       ao abrir Amigos e entra com 1 toque usando o codigo */
    "/api/amigos/convidar": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const p = playerById(state, body.playerId);
      if (!p || !(me.friends || []).includes(p.id))
        fail(404, "Só dá pra convidar quem é teu amigo.");
      const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (code.length !== 4) fail(400, "Código inválido.");
      const kind = body.kind === "equipe" ? "equipe" : "sala";
      const now = Date.now();
      p.friendInvites = (p.friendInvites || [])
        .filter((i) => !(i.fromId === me.id &&
          (i.kind === "equipe" ? "equipe" : "sala") === kind) &&
          now - (i.at || 0) < 30 * 60 * 1000);
      p.friendInvites.push({ fromId: me.id, code, at: now, kind });
      if (p.friendInvites.length > 20) p.friendInvites = p.friendInvites.slice(-20);
      return { ok: true, delivered: true, expiresAt: now + 30 * 60 * 1000,
               player: friendCard(state, p, me) };
    }),

    /* leitura leve (sem gravar no banco): o jogo pergunta de poucos em
       poucos segundos no lobby e mostra o convite na tela na hora */
    "/api/amigos/convites": async (body) => read((state) => {
      const { player: me } = authPlayer(state, body.token);
      const now = Date.now();
      const invites = (me.friendInvites || [])
        .filter((i) => now - (i.at || 0) < 30 * 60 * 1000)
        .map((i) => {
          const from = playerById(state, i.fromId);
          return { fromId: i.fromId, code: i.code, at: i.at,
                   kind: i.kind === "equipe" ? "equipe" : "sala",
                   from: from ? friendCard(state, from, me) : null };
        }).filter((i) => i.from);
      const friends = (me.friends || [])
        .map((id) => playerById(state, id)).filter(Boolean)
        .map((p) => friendCard(state, p, me))
        .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
      return { ok: true, invites, friends,
               profile: publicProfile(me) };
    }),

    /* LIKE no perfil visitado: 1 por dia por jogador, salvo na conta */
    "/api/amigos/like": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      touchSeen(me);
      const p = playerById(state, body.playerId);
      if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
      const r = giveLike(me, p, "perfil");
      return { ok: true, already: r.already, likes: r.likes,
               player: friendCard(state, p, me), profile: publicProfile(me) };
    }),

    /* cancelar convite que EU enviei (antes do amigo aceitar) */
    "/api/amigos/cancelar-convite": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      const p = playerById(state, body.playerId);
      if (!p) fail(404, "Jogador não encontrado.");
      const before = (p.friendInvites || []).length;
      p.friendInvites = (p.friendInvites || [])
        .filter((i) => !(i.fromId === me.id &&
          (!body.kind || (i.kind === "equipe" ? "equipe" : "sala") === body.kind)));
      return { ok: true, cancelled: before !== p.friendInvites.length };
    }),

    "/api/amigos/limpar-convite": async (body) => mutate((state) => {
      const { player: me } = authPlayer(state, body.token);
      me.friendInvites = (me.friendInvites || [])
        .filter((i) => !(i.fromId === Number(body.fromId) &&
          (!body.kind || (i.kind === "equipe" ? "equipe" : "sala") === body.kind)));
      return { ok: true, profile: publicProfile(me) };
    }),

    /* ===== PAINEL ADMINISTRATIVO (v22:42) =====
       Denuncia: jogador logado denuncia outro (motivo
       obrigatorio, prova opcional texto/link). Admin ve na
       aba Denuncias e pode resolver ou punir dali. */
    "/api/denuncia/criar": async (body, ip) => {
      rateLimit(ip, "denuncia", 20, 10 * 60 * 1000);
      return mutate((state) => {
        const { player: me } = authPlayer(state, body.token);
        const target = findPlayerByQuery(state, body);
        if (!target) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
        if (target.id === me.id)
          fail(400, "Não dá pra denunciar você mesmo 😄");
        /* motivo pronto da lista; texto livre antigo vira
           "outros" com a descricao = texto (compatibilidade) */
        let reasonCode = String(body.reasonCode || "");
        let description = cleanAdminText(body.description, 500);
        if (!REPORT_REASONS[reasonCode]) {
          /* codigo fora da lista nova (inclui os antigos
             toxico/ofensas/perfil) e recusado; texto livre
             sem codigo continua virando "outros" (compat.) */
          if (reasonCode)
            fail(400, "Motivo de denúncia inválido.");
          const free = cleanAdminText(body.reason, 300);
          if (!free)
            fail(400, "Escolhe o motivo da denúncia.");
          reasonCode = "outros";
          if (!description) description = free;
        }
        ensureAdmin(state);
        const now = Date.now();
        /* anti-spam: duplicada aberta nao duplica; limite por
           dia + cooldown entre denuncias do mesmo jogador */
        const dup = state.reports.find((r) =>
          (r.status === "pendente" || r.status === "em-analise") &&
          r.fromId === me.id && r.targetId === target.id);
        if (dup) return { __noSave:true, value:{ ok:true, already:true,
          report:reportPublic(dup, state) } };
        const mine = state.reports.filter((r) => r.fromId === me.id);
        const last = mine[mine.length - 1];
        if (last && now - last.at < REPORT_COOLDOWN_MS)
          fail(429, "Espera um pouquinho entre uma denúncia e outra.");
        if (mine.filter((r) => now - r.at < 86400000).length >=
            REPORT_DAY_LIMIT)
          fail(429, "Limite de denúncias por dia atingido. " +
            "Amanhã dá pra denunciar de novo.");
        const report = { id:adminId("rep"), targetId:target.id,
          targetName:target.name, fromId:me.id, fromName:me.name,
          reason:REPORT_REASONS[reasonCode], reasonCode,
          reasonLabel:REPORT_REASONS[reasonCode], description,
          proof:cleanAdminText(body.proof, 500),
          matchId:body.matchId
            ? cleanAdminText(body.matchId, 64) : null,
          mode:body.mode ? cleanAdminText(body.mode, 24) : null,
          source:body.source ? cleanAdminText(body.source, 24) : null,
          status:"pendente", at:now, resolvedAt:null,
          resolvedBy:null, resolution:null, outcome:null,
          banId:null, alertId:null };
        state.reports.push(report);
        /* denuncia de hack conversa com o anti-hack: gera alerta
           ligado a denuncia pra analise conjunta. So alerta:
           quantidade de denuncia NUNCA bane sozinho. */
        if (REPORT_HACK_REASONS.includes(reasonCode)) {
          const alert = addAntihackAlert(state, target, reasonCode,
            "media",
            "Denúncia de jogador: " + REPORT_REASONS[reasonCode] +
            " (denúncia " + report.id + ", por " + me.name +
            " ID " + me.id + ")" +
            (description ? " — " + description.slice(0, 160) : "") +
            ". Conferir prova antes de punir.",
            report.matchId, report.id);
          if (alert) report.alertId = alert.id;
        }
        return { ok:true, report:reportPublic(report, state) };
      });
    },

    /* Minhas denuncias: status visivel pra quem denunciou,
       sem dado privado do outro jogador */
    "/api/denuncia/minhas": async (body) => read((state) => {
      const { player: me } = authPlayer(state, body.token);
      ensureAdmin(state);
      return { ok:true, reports:state.reports
        .filter((r) => r.fromId === me.id)
        .slice(-30).reverse().map((r) => ({
          id:r.id, targetId:r.targetId, targetName:r.targetName,
          reasonLabel:reportReasonLabel(r),
          status:r.status, at:r.at,
          resolvedAt:r.resolvedAt || null,
          outcome:r.outcome || null })) };
    }),

    /* Banir: dono qualquer; moderador so temporario <=30d.
       Motivo obrigatorio (validado em applyBan). */
    "/api/dono/banir": async (body) => {
      const sess = authOwner(body.ownerToken);
      return mutate((state) => {
        const target = findPlayerByQuery(state, body);
        if (!target) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
        const ban = applyBan(state, sess, target, body);
        return { ok:true, ban:banPublic(ban) };
      });
    },

    "/api/dono/desbanir": async (body) => {
      const sess = authOwner(body.ownerToken);
      return mutate((state) => {
        ensureAdmin(state);
        let ban = body.banId
          ? state.bans.find((b) => b.id === String(body.banId)) : null;
        if (!ban) {
          const target = findPlayerByQuery(state, body);
          if (target) ban = activeBanOf(state, target);
        }
        if (!ban || !banPublic(ban).active)
          fail(404, "Banimento ativo não encontrado.");
        if (ban.kind === "permanente" && sess.level !== "dono")
          fail(403, "Só o dono desfaz ban permanente.");
        ban.active = false;
        ban.unbannedAt = Date.now();
        ban.unbannedBy = sess.name;
        ban.unbanReason = cleanAdminText(body.reason, 300) || null;
        const target = playerById(state, ban.playerId);
        logAdmin(state, sess, "desbanir",
          target || { id:ban.playerId, name:ban.playerName },
          ban.unbanReason || "sem motivo informado");
        return { ok:true, ban:banPublic(ban) };
      });
    },

    /* Denuncia (v22:44): pendente -> em-analise -> resolvida/
       rejeitada. Acoes: analise, advertir (aviso no correio do
       denunciado), punir (suspensao temporaria ou banimento),
       resolver (sem punir), rejeitar. Ao concluir, quem
       denunciou recebe aviso no correio SEM dado privado do
       outro (so se houve providencia ou nao se comprovou). */
    "/api/dono/denuncia-resolver": async (body) => {
      const sess = authOwner(body.ownerToken);
      return mutate((state) => {
        ensureAdmin(state);
        const report = state.reports.find((r) =>
          r.id === String(body.reportId || ""));
        if (!report) fail(404, "Denúncia não encontrada.");
        if (report.status === "resolvida" ||
            report.status === "rejeitada")
          fail(409, "Essa denúncia já foi concluída.");
        const action = String(body.action || "resolver");
        const note = cleanAdminText(body.reason, 300);
        if (action === "analise") {
          report.status = "em-analise";
          report.resolution = note || "em análise pela administração";
          logAdmin(state, sess, "denuncia-analise",
            { id:report.targetId, name:report.targetName },
            report.reasonLabel || report.reason);
          return { ok:true, report:reportPublic(report, state),
                   ban:null };
        }
        let ban = null;
        if (action === "punir") {
          const target = playerById(state, report.targetId);
          if (!target) fail(404, "Jogador denunciado não existe mais.");
          ban = applyBan(state, sess, target,
            { kind:body.kind, days:body.days,
              reason:note || ("Denúncia confirmada: " +
                (report.reasonLabel || report.reason)),
              reportId:report.id });
          report.banId = ban.id;
          report.outcome = ban.kind === "permanente"
            ? "banimento" : "suspensao";
          report.resolution = "punido: " + ban.kind +
            (ban.days ? " " + ban.days + " dias" : "");
          report.status = "resolvida";
        } else if (action === "advertir") {
          const target = playerById(state, report.targetId);
          if (!target) fail(404, "Jogador denunciado não existe mais.");
          sendMail(target, { kind:"aviso",
            dedupe:"advertencia:" + report.id,
            title:"⚠️ Advertência da administração",
            body:"Tu recebeu uma advertência por: " +
              (report.reasonLabel || report.reason) + ". " +
              (note ? note + " " : "") +
              "Respeita as regras pra não levar suspensão ou " +
              "banimento. — Administração do Zona de Fogo 3D" });
          report.outcome = "advertencia";
          report.resolution = "advertência enviada no correio" +
            (note ? ": " + note : "");
          report.status = "resolvida";
        } else if (action === "rejeitar") {
          report.outcome = "rejeitada";
          report.resolution = note ||
            "rejeitada: infração não comprovada";
          report.status = "rejeitada";
        } else {
          report.outcome = "sem-punicao";
          report.resolution = note || "resolvida sem punição";
          report.status = "resolvida";
        }
        report.resolvedAt = Date.now();
        report.resolvedBy = sess.name;
        /* avisa quem denunciou, sem revelar punicao/dado privado */
        const reporter = playerById(state, report.fromId);
        if (reporter) sendMail(reporter, { kind:"aviso",
          dedupe:"denuncia-fim:" + report.id,
          title:"🚩 Análise da tua denúncia concluída",
          body:"A denúncia contra " + report.targetName +
            " (" + (report.reasonLabel || report.reason) +
            ") foi analisada. " +
            (report.status === "rejeitada"
              ? "Não foi comprovada infração dessa vez. " +
                "Obrigado por avisar!"
              : report.outcome === "sem-punicao"
                ? "Foi resolvida pela administração. " +
                  "Obrigado por avisar!"
                : "Providências foram tomadas. " +
                  "Obrigado por ajudar a manter o jogo limpo!") });
        logAdmin(state, sess, "denuncia-" + action,
          { id:report.targetId, name:report.targetName },
          report.resolution);
        return { ok:true, report:reportPublic(report, state),
                 ban:ban ? banPublic(ban) : null };
      });
    },

    /* Anti-hack: admin revisa o alerta (nunca pune sozinho;
       punir e pelo banir, com motivo, depois de ver a prova) */
    "/api/dono/antihack-revisar": async (body) => {
      const sess = authOwner(body.ownerToken);
      return mutate((state) => {
        ensureAdmin(state);
        const alert = state.antihackAlerts.find((a) =>
          a.id === String(body.alertId || ""));
        if (!alert) fail(404, "Alerta não encontrado.");
        alert.status = "revisado";
        alert.reviewedBy = sess.name;
        alert.reviewedAt = Date.now();
        logAdmin(state, sess, "antihack-revisar",
          { id:alert.playerId, name:alert.playerName },
          alert.kind + ": " + alert.evidence);
        return { ok:true, alert:alertPublic(alert) };
      });
    },

    /* Historico completo de um jogador (dono e moderador;
       e-mail/conta so dono, dentro de playerHistoryPublic) */
    "/api/dono/jogador": async (body) => {
      const sess = authOwner(body.ownerToken);
      return read((state) => {
        const p = findPlayerByQuery(state, body);
        if (!p) fail(404, "Jogador não encontrado. Confere o ID ou o nome exato.");
        return { ok:true, player:playerHistoryPublic(state, p, sess) };
      });
    },

    /* Contas (SO dono): trocar login, e-mail ou redefinir PIN.
       Tudo registrado em accountChanges + adminLog. */
    "/api/dono/conta-alterar": async (body) => {
      const sess = authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const p = findPlayerByQuery(state, body);
        if (!p) fail(404, "Conta não encontrada. Confere o ID ou o nome exato.");
        ensureAdmin(state);
        const field = String(body.field || "");
        let from = "", to = "";
        if (field === "login") {
          const name = cleanRenameName(body.value);
          const oldKey = Object.keys(state.players)
            .find((k) => state.players[k] === p);
          const newKey = name.toLowerCase();
          if (name === p.name) fail(400, "Esse já é o login dele.");
          if (newKey !== oldKey && state.players[newKey])
            fail(409, "Esse nome já está sendo usado por outro jogador.");
          from = p.name; to = name;
          p.name = name;
          if (newKey !== oldKey) {
            state.players[newKey] = p;
            delete state.players[oldKey];
            for (const s2 of Object.values(state.sessions))
              if (s2.player === oldKey) s2.player = newKey;
            for (const o of Object.values(state.orders))
              if (o.player === oldKey) { o.player = newKey; o.playerName = name; }
          }
          for (const b of state.bans)
            if (b.playerId === p.id) b.playerName = name;
          for (const r of state.reports) {
            if (r.targetId === p.id) r.targetName = name;
            if (r.fromId === p.id) r.fromName = name;
          }
        } else if (field === "email") {
          const email = String(body.value || "").trim().toLowerCase().slice(0, 120);
          if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
            fail(400, "E-mail inválido.");
          from = p.email || ""; to = email;
          if (from === to) fail(400, "Esse já é o e-mail dele.");
          p.email = email;
        } else if (field === "pin") {
          const pin = checkPin(body.value);
          from = "••••"; to = "•••• (novo)";
          p.salt = crypto.randomBytes(16).toString("hex");
          p.pinHash = hashPin(pin, p.salt);
          p.failCount = 0; p.lockUntil = 0;
          /* PIN novo derruba as sessoes antigas da conta */
          for (const [h, s2] of Object.entries(state.sessions))
            if (s2 && state.players[s2.player] &&
                state.players[s2.player].id === p.id)
              delete state.sessions[h];
        } else fail(400, "Campo inválido (login, email ou pin).");
        state.accountChanges.push({ id:adminId("acc"), at:Date.now(),
          by:sess.name, level:sess.level, playerId:p.id,
          playerName:p.name, field, from, to });
        logAdmin(state, sess, "conta-" + field, p,
          field === "pin" ? "PIN redefinido" : (from + " → " + to));
        return { ok:true, player:playerHistoryPublic(state, p, sess) };
      });
    },

    /* Senha do moderador (SO dono define; vazio remove) */
    "/api/dono/moderador-senha": async (body) => {
      const sess = authAdminLevel(body.ownerToken, "dono");
      return mutate((state) => {
        const pw = String(body.password || "");
        if (!pw) {
          delete state.config.moderator;
          logAdmin(state, sess, "moderador-senha", null,
            "senha do moderador removida");
          return { ok:true, moderatorSet:false };
        }
        if (pw.length < 6)
          fail(400, "Senha do moderador precisa de pelo menos 6 caracteres.");
        if (pw === ownerPassword)
          fail(400, "Senha do moderador tem que ser diferente da do dono.");
        const salt = crypto.randomBytes(16).toString("hex");
        state.config.moderator = { salt, hash:hashPin(pw, salt) };
        logAdmin(state, sess, "moderador-senha", null,
          "senha do moderador definida/alterada");
        return { ok:true, moderatorSet:true };
      });
    }
  };

  return {
    configured: !!adapter,
    maintenance: maintenance(),
    kind: adapter ? adapter.kind : null,
    isShopRoute(pathname) { return Object.prototype.hasOwnProperty.call(routes, pathname); },
    async handle(pathname, body, ip) {
      return routes[pathname](body || {}, ip || "?");
    },
    /* Resultado da sala ranqueada online (servidor decide): credita
       pontos na conta da sessao, 1x por partida. Sem conta = null
       (cliente guarda local). */
    async applyRankedOnline(sessionToken, result) {
      if (!adapter || !sessionToken) return null;
      try {
        return await mutate((state) => {
          const { player } = authPlayer(state, sessionToken);
          const r = applyRankedResult(player, result || {},
            state.config.ranked.season, state);
          return Object.assign({ ok:true }, r,
            { profile:publicProfile(player),
              season:rankedSeasonPublic(state) });
        });
      } catch (e) { return null; }
    },
    /* Resultado da sala CONTRA SQUAD online (servidor decide):
       credita patente CS + XP/ouro na conta, 1x por partida. */
    async applyCsOnline(sessionToken, result) {
      if (!adapter || !sessionToken) return null;
      try {
        return await mutate((state) => {
          const { player } = authPlayer(state, sessionToken);
          const r = applyCsResult(player, result || {}, state);
          return Object.assign({ ok:true }, r,
            { profile:publicProfile(player) });
        });
      } catch (e) { return null; }
    },
    /* LIKE telando/resultado: 1 por partida por jogador, salvo na
       conta de quem recebe. Quem da precisa de conta; alvo sem conta
       (bot/guest) volta null e o servidor conta so na sala. */
    async applyMatchLike(sessionToken, targetAccountId, matchKey) {
      if (!adapter || !sessionToken || !targetAccountId) return null;
      try {
        return await mutate((state) => {
          const { player: me } = authPlayer(state, sessionToken);
          const target = playerById(state, targetAccountId);
          if (!target) return { __noSave: true, value: null };
          const r = giveLike(me, target, "partida", matchKey);
          return { ok: true, already: r.already, likes: r.likes,
                   profile: publicProfile(me) };
        });
      } catch (e) { return null; }
    },
    /* Banimento ativo da conta da sessao (servidor barra a
       entrada em fila/sala online). null = pode jogar. */
    async banForSession(token) {
      if (!adapter || !token) return null;
      try {
        return await read((state) => {
          const h = crypto.createHash("sha256")
            .update(String(token)).digest("hex");
          const s2 = state.sessions[h];
          if (!s2 || s2.exp < Date.now()) return null;
          const p = state.players[s2.player];
          const ban = p && activeBanOf(state, p);
          return ban ? { banned:true, kind:ban.kind,
            reason:ban.reason, until:ban.until,
            message:banMessage(ban) } : null;
        });
      } catch (e) { return null; }
    },
    /* Sinal anti-hack vindo do servidor da sala (velocidade,
       tiro atraves de parede, dano impossivel...): vira
       ALERTA pro admin revisar. NUNCA bane sozinho. */
    async reportAntihack(sessionToken, signal) {
      if (!adapter || !sessionToken || !signal) return null;
      try {
        return await mutate((state) => {
          const h = crypto.createHash("sha256")
            .update(String(sessionToken)).digest("hex");
          const s2 = state.sessions[h];
          if (!s2 || s2.exp < Date.now())
            return { __noSave:true, value:null };
          const p = state.players[s2.player];
          if (!p) return { __noSave:true, value:null };
          const alert = addAntihackAlert(state, p,
            cleanAdminText(signal.kind, 40) || "suspeito",
            signal.severity === "alta" ? "alta" : "media",
            signal.evidence, signal.matchId);
          return alert ? { ok:true, alert:alertPublic(alert) }
            : { __noSave:true, value:null };
        });
      } catch (e) { return null; }
    },
    async cosmeticsForSession(token) {
      if (!adapter || !token) return null;
      try {
        return await read((state) => {
          const { player } = authPlayer(state, token);
          return cosmeticsOf(player);
        });
      } catch (e) { return null; }
    },
    _internals: { cleanMatchEntry, pushMatchHistory, matchHistoryPublic, pixCode, crc16, ITEMS, ITEM_GOLD_PRICE, defaultState, LEVEL_MAX, xpForNext, xpThreshold, levelFromXp, levelBonus, xpForMatch, goldForMatch, GOLD_REWARDS_DEFAULT, RANK_TIERS, rankFromPoints, rankedDelta, rankedQuitPenalty, csDelta, ensureCsPlayer, csPublic }
  };
}

module.exports = { createShop, CHARACTERS, cleanCharacter, pixCode, crc16, ITEMS, GUN_THEMES, GUN_WEAPON_NAMES, LEGACY_GUN_IDS, ITEM_GOLD_PRICE, LEVEL_MAX, xpForNext, xpThreshold, levelFromXp, levelBonus, xpForMatch, goldForMatch, GOLD_REWARDS_DEFAULT, RANK_TIERS, RANK_START_POINTS, rankFromPoints, rankedDelta, rankedQuitPenalty, csDelta };
