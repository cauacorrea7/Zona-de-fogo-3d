"use strict";
/* Testes da loja de moedas: servidor local com banco de arquivo (so teste),
   mock do Upstash (formato REST) e modo manutencao sem banco. */
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createShop, crc16 } = require("./shop");

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ok  " + name); }
  else { failed++; console.log("FALHOU " + name + (extra ? " :: " + extra : "")); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(port, env) {
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: Object.assign({}, process.env, { PORT: String(port) }, env),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  return { child, log: () => log };
}
async function waitHealth(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch("http://127.0.0.1:" + port + "/health");
      if (r.ok) return await r.json();
    } catch (e) {}
    await sleep(150);
  }
  throw new Error("servidor nao subiu na porta " + port);
}
async function post(port, pathName, body) {
  const r = await fetch("http://127.0.0.1:" + port + pathName, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {})
  });
  const j = await r.json().catch(() => ({}));
  j._status = r.status;
  return j;
}

async function mockUpstashTest() {
  console.log("\n== Mock Upstash (formato REST + CAS) ==");
  let stored = null, sawAuth = false, sawEval = false;
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.headers.authorization === "Bearer token-de-teste") sawAuth = true;
      const args = JSON.parse(body || "[]");
      let result = null;
      if (args[0] === "GET") result = stored;
      else if (args[0] === "EVAL") {
        sawEval = true;
        const expected = Number(args[4]);
        const doc = args[5];
        const curVersion = stored ? JSON.parse(stored).version : 0;
        if (curVersion === expected) { stored = doc; result = 1; } else result = 0;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const shop = createShop({
    UPSTASH_REDIS_REST_URL: "http://127.0.0.1:" + port,
    UPSTASH_REDIS_REST_TOKEN: "token-de-teste",
    OWNER_PASSWORD: "dono-teste"
  });
  const reg = await shop.handle("/api/loja/registrar", { name: "Mock", pin: "1234" }, "127.0.0.1");
  check("mock: conta criada via Upstash REST", reg.ok && reg.profile.coins === 0);
  const login = await shop.handle("/api/loja/login", { name: "Mock", pin: "1234" }, "127.0.0.1");
  check("mock: login le do banco", login.ok && !!login.token);
  check("mock: header Authorization Bearer enviado", sawAuth);
  check("mock: gravacao atomica via EVAL/CAS", sawEval);
  srv.close();
}

async function main() {
  await mockUpstashTest();

  console.log("\n== Loja completa (banco de arquivo de teste) ==");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zf-loja-"));
  const dbFile = path.join(dir, "loja.json");
  const PORT = 18741;
  let srv = startServer(PORT, { LOJA_DB_FILE: dbFile, OWNER_PASSWORD: "senha-dono-teste" });
  try {
    const health = await waitHealth(PORT);
    check("health: loja ativa", health.loja === "ativa", JSON.stringify(health));

    const page = await (await fetch("http://127.0.0.1:" + PORT + "/")).text();
    check("pagina tem LOJA DE MOEDAS + JOGAR + ONLINE",
      page.includes("LOJA DE MOEDAS") && page.includes("JOGAR") && page.includes("ONLINE COM AMIGOS"));

    let j = await post(PORT, "/api/loja/status");
    check("status: pacotes padrao 100/550/1200/3200",
      j.packages.map((p) => p.coins).join(",") === "100,550,1200,3200");
    check("status: precos R$2/10/20/50",
      j.packages.map((p) => p.priceCents).join(",") === "200,1000,2000,5000");
    check("status: Pix ainda nao cadastrado", j.pixReady === false);

    j = await post(PORT, "/api/loja/registrar", { name: "Vice", pin: "1234" });
    check("criar conta: saldo 0", j.ok && j.profile.coins === 0, JSON.stringify(j));
    const token = j.token;
    j = await post(PORT, "/api/loja/registrar", { name: "vice", pin: "9999" });
    check("nome repetido bloqueado", j._status === 409);
    j = await post(PORT, "/api/loja/login", { name: "Vice", pin: "0000" });
    check("login PIN errado = 401", j._status === 401);
    j = await post(PORT, "/api/loja/login", { name: "Vice", pin: "1234" });
    check("login certo", j.ok && j.profile.name === "Vice");
    const token2 = j.token;

    // pedido antes de cadastrar Pix: bloqueado
    j = await post(PORT, "/api/loja/pedido", { token: token2, packageId: "p100" });
    check("pedido sem Pix cadastrado bloqueado", j._status === 503, JSON.stringify(j));

    // dono: senha errada e certa, cadastra Pix de teste
    j = await post(PORT, "/api/dono/login", { password: "errada" });
    check("dono senha errada = 401", j._status === 401);
    j = await post(PORT, "/api/dono/login", { password: "senha-dono-teste" });
    check("dono login certo", j.ok && !!j.ownerToken);
    const owner = j.ownerToken;
    j = await post(PORT, "/api/dono/config", {
      ownerToken: owner, pixKey: "vice@teste.com", pixName: "Vice Teste", city: "SAO PAULO"
    });
    check("dono cadastra Pix", j.ok && j.config.pixKey === "vice@teste.com");

    // pedido pacote 100 moedas R$2
    j = await post(PORT, "/api/loja/pedido", { token: token2, packageId: "p100" });
    check("pedido criado aguardando", j.ok && j.order.status === "aguardando", JSON.stringify(j));
    const order1 = j.order;
    const pix = order1.pixCode;
    check("pix copia e cola: chave + valor 2.00 + codigo do pedido",
      pix.includes("vice@teste.com") && pix.includes("54042.00") && pix.includes(order1.code), pix);
    check("pix copia e cola: CRC16 valido",
      pix.slice(-4) === crc16(pix.slice(0, -4)), pix.slice(-8));
    check("pix copia e cola: comeca com 000201 e tem br.gov.bcb.pix",
      pix.startsWith("000201") && pix.includes("br.gov.bcb.pix"));

    // dono confirma 2x em paralelo: credita 1 vez so
    const [c1, c2] = await Promise.all([
      post(PORT, "/api/dono/confirmar", { ownerToken: owner, code: order1.code }),
      post(PORT, "/api/dono/confirmar", { ownerToken: owner, code: order1.code })
    ]);
    check("confirmar 2x: os dois respondem ok", c1.ok && c2.ok);
    j = await post(PORT, "/api/loja/me", { token: token2 });
    check("moedas creditadas 1 vez so (100)", j.profile.coins === 100, "saldo=" + j.profile.coins);
    j = await post(PORT, "/api/dono/confirmar", { ownerToken: owner, code: order1.code });
    check("confirmar de novo: already, sem duplicar", j.ok && j.already === true);
    j = await post(PORT, "/api/loja/me", { token: token2 });
    check("saldo continua 100", j.profile.coins === 100);

    // segundo pedido recusado: sem moedas
    j = await post(PORT, "/api/loja/pedido", { token: token2, packageId: "p550" });
    const order2 = j.order;
    check("pedido 2: 550 moedas R$10 no Pix",
      order2.coins === 550 && order2.pixCode.includes("54105.00") === false && order2.pixCode.includes("10.00"));
    j = await post(PORT, "/api/dono/recusar", { ownerToken: owner, code: order2.code });
    check("dono recusa pedido 2", j.ok && j.order.status === "recusado");
    j = await post(PORT, "/api/loja/me", { token: token2 });
    check("recusado nao credita (saldo 100)", j.profile.coins === 100);

    // gastar: dono baixa preco de 2 itens pra 60; saldo 100; compra dupla em paralelo
    j = await post(PORT, "/api/dono/config", {
      ownerToken: owner, itemPrices: { skin_ouro: 60, arma_ouro: 60 }
    });
    check("dono edita preco dos itens", j.ok && j.config.itemPrices.skin_ouro === 60);
    const [b1, b2] = await Promise.all([
      post(PORT, "/api/loja/comprar-item", { token: token2, itemId: "skin_ouro" }),
      post(PORT, "/api/loja/comprar-item", { token: token2, itemId: "arma_ouro" })
    ]);
    const wins = [b1, b2].filter((x) => x.ok).length;
    check("gasto duplo em paralelo: so 1 compra passa", wins === 1,
      JSON.stringify([b1._status, b2._status]));
    j = await post(PORT, "/api/loja/me", { token: token2 });
    check("saldo apos gasto = 40 (sem negativo)", j.profile.coins === 40, "saldo=" + j.profile.coins);
    check("item comprado equipado", Object.values(j.profile.equipped).some(Boolean));

    // sem saldo: titulo lenda 1000
    j = await post(PORT, "/api/loja/comprar-item", { token: token2, itemId: "titulo_lenda" });
    check("comprar sem saldo bloqueado", j._status === 402);
    j = await post(PORT, "/api/loja/me", { token: token2 });
    check("saldo intacto apos bloqueio (40)", j.profile.coins === 40);

    // equipar/desequipar o item que tem
    const ownedItem = j.profile.items[0];
    const slot = ownedItem.startsWith("skin") ? "skin" : "gun";
    j = await post(PORT, "/api/loja/equipar", { token: token2, slot, itemId: null });
    check("desequipar funciona", j.ok && j.profile.equipped[slot] === null);
    j = await post(PORT, "/api/loja/equipar", { token: token2, slot, itemId: ownedItem });
    check("equipar de novo funciona", j.ok && j.profile.equipped[slot] === ownedItem);

    // ajuste manual do dono
    j = await post(PORT, "/api/dono/saldo", { ownerToken: owner, name: "Vice", delta: 960 });
    check("dono ajusta saldo +960 = 1000", j.ok && j.coins === 1000);
    j = await post(PORT, "/api/loja/comprar-item", { token: token2, itemId: "titulo_lenda" });
    check("compra titulo LENDA por 1000", j.ok && j.profile.coins === 0 &&
      j.profile.equipped.title === "titulo_lenda");

    // painel: historico e totais
    j = await post(PORT, "/api/dono/painel", { ownerToken: owner });
    check("painel: 1 venda, receita R$2,00",
      j.totals.sales === 1 && j.totals.revenueCents === 200, JSON.stringify(j.totals));
    check("painel: nenhum pendente", j.pending.length === 0);
    check("painel: jogador listado com saldo 0",
      j.players.length === 1 && j.players[0].coins === 0);

    // online continua: criar sala com sessao -> cosmeticos no snapshot
    j = await post(PORT, "/api/create", { name: "Vice", color: 16744448, sessionToken: token2 });
    check("online: criar sala continua funcionando", j.ok && !!j.code);
    const me = (j.players || []).find((p) => p.id === j.id);
    check("online: titulo equipado vai pro snapshot",
      !!me && me.cosmetics && me.cosmetics.title === "titulo_lenda",
      JSON.stringify(me && me.cosmetics));

    // reiniciar servidor: conta/saldo/pedidos sobrevivem
    srv.child.kill("SIGTERM");
    await sleep(400);
    srv = startServer(PORT, { LOJA_DB_FILE: dbFile, OWNER_PASSWORD: "senha-dono-teste" });
    await waitHealth(PORT);
    j = await post(PORT, "/api/loja/login", { name: "Vice", pin: "1234" });
    check("apos reiniciar: login ok, itens mantidos",
      j.ok && j.profile.items.length === 2 && j.profile.equipped.title === "titulo_lenda",
      JSON.stringify(j.profile));
    j = await post(PORT, "/api/loja/pedidos", { token: j.token });
    check("apos reiniciar: pedidos mantidos (pago + recusado)",
      j.orders.length === 2 && j.orders.some((o) => o.status === "pago") &&
      j.orders.some((o) => o.status === "recusado"));
  } finally {
    srv.child.kill("SIGTERM");
  }

  console.log("\n== Sem banco: manutencao, jogo continua ==");
  const PORT2 = 18742;
  const srv2 = startServer(PORT2, { UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "", LOJA_DB_FILE: "", OWNER_PASSWORD: "" });
  try {
    const health = await waitHealth(PORT2);
    check("sem banco: health loja=manutencao", health.loja === "manutencao");
    let j = await post(PORT2, "/api/loja/status");
    check("sem banco: status maintenance", j.maintenance === true);
    j = await post(PORT2, "/api/loja/registrar", { name: "Vice", pin: "1234" });
    check("sem banco: nao aceita conta/pedido (503)", j._status === 503);
    j = await post(PORT2, "/api/create", { name: "Vice", color: 16744448 });
    check("sem banco: online continua criando sala", j.ok && !!j.code);
  } finally {
    srv2.child.kill("SIGTERM");
  }

  console.log("\nResultado: " + passed + " passaram, " + failed + " falharam");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
