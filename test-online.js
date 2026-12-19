"use strict";
/* Teste do online: sobe o servidor e simula 2 clientes na mesma sala.
   Uso: node test-online.js   (nao precisa instalar nada) */
const { spawn } = require("child_process");
const http = require("http");
const path = require("path");

const PORT = 34567;
const BASE = "http://127.0.0.1:" + PORT;
let passed = 0, failed = 0;
function check(label, cond, extra) {
  if (cond) { passed++; console.log("  OK   " + label + (extra ? " — " + extra : "")); }
  else { failed++; console.log("  FALHOU " + label + (extra ? " — " + extra : "")); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function post(p, body) {
  const r = await fetch(BASE + p, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
function sseClient(code, id, token) {
  const client = { snaps: [], events: [], req: null };
  const url = BASE + "/api/events?code=" + code + "&id=" + id + "&token=" + token;
  client.req = http.get(url, (res) => {
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        try {
          const data = JSON.parse(line.slice(6));
          if (data.type === "snap") client.snaps.push(data);
          else if (data.type === "event") client.events.push(data.ev);
        } catch (e) {}
      }
    });
  });
  client.lastSnap = () => client.snaps[client.snaps.length - 1];
  client.close = () => { try { client.req.destroy(); } catch (e) {} };
  return client;
}
async function waitFor(label, fn, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 4000)) {
    const v = fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error("timeout esperando: " + label);
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: String(PORT), PLAYER_TIMEOUT_MS: "2500" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
  try {
    await waitFor("servidor subir", () => serverLog.includes("online na porta"), 5000);
    console.log(serverLog.trim());

    console.log("\n[Pagina do jogo]");
    const page = await fetch(BASE + "/");
    const html = await page.text();
    check("GET / responde 200", page.status === 200, html.length + " bytes");
    check("tela inicial tem JOGAR (solo)", html.includes('id="btnPlay"'));
    check("tela inicial tem ONLINE COM AMIGOS", html.includes("ONLINE COM AMIGOS"));
    check("painel tem CRIAR SALA e ENTRAR", html.includes("CRIAR SALA") && html.includes("ENTRAR NA SALA"));
    const gz = await fetch(BASE + "/", { headers: { "Accept-Encoding": "gzip" } });
    check("pagina servida com gzip", gz.headers.get("content-encoding") === "gzip");
    await gz.text();

    console.log("\n[Sala: criar, entrar, codigo errado, sala cheia]");
    const a = (await post("/api/create", { name: "Vice", color: 0xff8a1e })).json;
    check("Vice cria sala", a.ok && /^[A-Z2-9]{4}$/.test(a.code), "codigo " + a.code);
    const wrong = await post("/api/join", { code: "ZZZZ", name: "X" });
    check("codigo errado = 404", wrong.status === 404 && wrong.json.error === "sala_nao_encontrada");
    const b = (await post("/api/join", { code: a.code, name: "Amigo", color: 0x2e9bff })).json;
    check("Amigo entra com o codigo", b.ok && b.players.length === 2, "2 jogadores na sala");
    check("spawns diferentes", a.spawn.join() !== b.spawn.join(), a.spawn + " x " + b.spawn);

    const sseA = sseClient(a.code, a.id, a.token);
    const sseB = sseClient(b.code, b.id, b.token);
    const credA = { code: a.code, id: a.id, token: a.token };
    const credB = { code: b.code, id: b.id, token: b.token };
    // mantem os dois "vivos" mandando estado, igual ao jogo (a cada 120 ms no teste)
    const posA = { x: 10, y: 0, z: 20, ry: 1.2, w: "rifle", sp: 6, g: 1, f: 0 };
    const posB = { x: 14, y: 0, z: 20, ry: -1.5, w: "pistola", sp: 0, g: 1, f: 0 };
    const keepAlive = setInterval(() => {
      post("/api/state", { ...credA, s: posA }).catch(() => {});
      post("/api/state", { ...credB, s: posB }).catch(() => {});
    }, 120);
    await sleep(400);

    console.log("\n[Sincronizacao de posicao/zona]");
    const snapB = await waitFor("snapshot no cliente B", () => sseB.lastSnap());
    const seenA = snapB.players.find((p) => p.id === a.id);
    check("B ve A na posicao certa", seenA && seenA.x === 10 && seenA.z === 20 && seenA.weapon === "rifle",
      "A em (" + seenA.x + "," + seenA.z + ") com " + seenA.weapon);
    check("snapshot traz a zona do servidor", snapB.zone && snapB.zone.r > 100 && snapB.zone.phase === "wait",
      "raio " + snapB.zone.r + ", etapa " + snapB.zone.stage);
    const snapA = sseA.lastSnap();
    check("zona igual pros dois", snapA.zone.r === snapB.zone.r && snapA.zone.x === snapB.zone.x);
    check("snapshots chegando ~10x/s", sseB.snaps.length >= 2, sseB.snaps.length + " snapshots em ~0,4 s");

    console.log("\n[Tiro, dano, granada, kit]");
    await post("/api/event", { ...credA, ev: { kind: "shot", weapon: "rifle", from: [10, 1.5, 20], to: [[14, 1.4, 20]] } });
    const shotEv = await waitFor("evento de tiro no B", () => sseB.events.find((e) => e.kind === "shot"));
    check("B recebe o efeito do tiro de A", shotEv.weapon === "rifle" && shotEv.to[0][0] === 14);
    const hit1 = await post("/api/event", { ...credA, ev: { kind: "hit", target: b.id, dmg: 30, head: false } });
    check("servidor aplica dano 30 (vida 100 -> 70)", hit1.json.targetHp === 70, "targetHp=" + hit1.json.targetHp);
    await post("/api/event", { ...credA, ev: { kind: "boom", x: 21, y: 0.4, z: 20 } });
    const boomEv = await waitFor("evento de explosao no B", () => sseB.events.find((e) => e.kind === "boom"));
    check("B recebe a explosao da granada", boomEv.x === 21);
    const snapAfterBoom = await waitFor("dano da granada no snapshot", () => {
      const s = sseB.lastSnap();
      const me = s && s.players.find((p) => p.id === b.id);
      return me && me.hp < 70 ? me : null;
    });
    check("granada deu dano em area", snapAfterBoom.hp < 70, "vida do B agora " + snapAfterBoom.hp);
    const heal = await post("/api/event", { ...credB, ev: { kind: "heal" } });
    check("kit medico cura +55", heal.json.hp > snapAfterBoom.hp && heal.json.hp <= 100, snapAfterBoom.hp + " -> " + heal.json.hp);

    console.log("\n[Morte e respawn]");
    const kill = await post("/api/event", { ...credA, ev: { kind: "hit", target: b.id, dmg: 500, head: true } });
    check("dano exagerado e limitado e mata", kill.json.targetHp === 0);
    const deathEv = await waitFor("evento de morte", () => sseB.events.find((e) => e.kind === "death"));
    check("aviso de morte com assassino", deathEv.victimName === "Amigo" && deathEv.killerName === "Vice");
    const deadCheck = await waitFor("B morto no snapshot", () => {
      const snap = sseA.lastSnap();
      if (!snap) return null;
      const dead = snap.players.find((p) => p.id === b.id);
      const killer = snap.players.find((p) => p.id === a.id);
      return dead && killer && dead.alive === false && killer.kills === 1 ? true : null;
    });
    check("B morto no snapshot, A com 1 eliminacao", !!deadCheck);
    console.log("  ... esperando o respawn (4 s)");
    const respawnEv = await waitFor("respawn do B", () => sseB.events.find((e) => e.kind === "respawn"), 6000);
    check("B volta (respawn) em outro ponto", typeof respawnEv.x === "number", "renasceu em (" + respawnEv.x + "," + respawnEv.z + ")");
    const aliveAgain = await waitFor("B vivo de novo", () => {
      const s = sseB.lastSnap();
      const me = s && s.players.find((p) => p.id === b.id);
      return me && me.alive && me.hp === 100 ? me : null;
    });
    check("B vivo com vida cheia", !!aliveAgain);

    console.log("\n[Sala cheia, timeout e saida]");
    const extras = [];
    for (let i = 0; i < 6; i++)
      extras.push((await post("/api/join", { code: a.code, name: "Extra" + i })).json);
    check("sala aceita ate 8", extras.every((e) => e.ok));
    const ninth = await post("/api/join", { code: a.code, name: "Nono" });
    check("9o jogador = sala cheia (409)", ninth.status === 409 && ninth.json.error === "sala_cheia");
    console.log("  ... extras param de mandar estado; esperando timeout (2,5 s no teste)");
    await waitFor("extras removidos por timeout", () => {
      const s = sseA.lastSnap();
      return s && s.players.length === 2 ? s : null;
    }, 6000);
    check("jogador que some e removido (timeout)", true, "sala voltou pra 2 jogadores");
    await post("/api/leave", credB);
    await waitFor("B saiu", () => {
      const s = sseA.lastSnap();
      return s && s.players.length === 1 ? s : null;
    });
    check("sair da sala remove o jogador", true);
    await post("/api/leave", credA);
    await sleep(300);
    const health = await (await fetch(BASE + "/health")).json();
    check("sala vazia e apagada", health.rooms === 0, "salas restantes: " + health.rooms);

    clearInterval(keepAlive);
    sseA.close(); sseB.close();
  } finally {
    server.kill();
  }
  console.log("\nRESULTADO: " + passed + " passaram, " + failed + " falharam");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("ERRO NO TESTE:", e.message); process.exit(1); });
