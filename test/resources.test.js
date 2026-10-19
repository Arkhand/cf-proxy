/**
 * Test de las piezas propias que faltan (lib/resources.js y `cf-proxy resources create`).
 *
 * Que se considera faltante segun lo que vio el arranque, y que la consola crea
 * cada pieza con los comandos y nombres de mta.yaml, en el space del perfil,
 * cortando en el primer comando que falla. Usa el `cf` falso.
 *
 * Uso:  node test/resources.test.js
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

let failed = 0;
function ok(name, cond) {
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
	if (!cond) failed++;
}

const root = path.join(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cfp-res-"));
const fakeLog = path.join(tmp, "fake-cf.log");
process.env.CF_PROXY_HOME = path.join(tmp, "home");
process.env.CF_PROXY_LAUNCHER_DIR = path.join(tmp, "sin-launcher");
process.env.CF_PROXY_CF_BIN = path.join(__dirname, "fake-cf.js");
process.env.CF_TARGET_HOME = path.join(tmp, "sessions");
process.env.FAKE_CF_LOG = fakeLog;

const CLI = path.join(root, "bin", "cf-proxy.js");
const lastJson = (text) => { try { return JSON.parse(text.trim().split("\n").pop()); } catch (e) { return {}; } };
const cli = (args, env = {}) => {
	const r = spawnSync(process.execPath, [CLI, ...args, "--json"], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" });
	return { status: r.status, body: lastJson(r.stdout), stderr: r.stderr };
};
const calls = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).args) : []);
const resetCalls = () => fs.rmSync(fakeLog, { force: true });

const resources = require("../lib/resources");
const profiles = require("../lib/profiles");

// --- que falta ---------------------------------------------------------------
const all = { hasXsuaa: true, hasConnectivity: true, onPremise: true, startedApps: [] };
ok("con todo andando no falta nada", resources.missing(all).length === 0);
ok("sin xsuaa propio falta xsuaa", resources.missing({ ...all, hasXsuaa: false }).join() === "xsuaa");
ok("sin on-premise ni app propia falta la app",
	resources.missing({ ...all, onPremise: false }).join() === "app");
ok("sin on-premise pero con la app propia corriendo no falta la app",
	resources.missing({ ...all, onPremise: false, startedApps: ["cf-dest-app"] }).length === 0);
ok("el caso OwensCorning: reutiliza connectivity, falta xsuaa y app",
	resources.missing({ ...all, hasXsuaa: false, onPremise: false, startedApps: ["otra"] }).join() === "xsuaa,app");
ok("sin connectivity faltan connectivity y app",
	resources.missing({ ...all, hasConnectivity: false, onPremise: false }).join() === "connectivity,app");
const described = resources.describe(["xsuaa"])[0];
ok("describe da nombre, que habilita y que crea",
	described.resource === "cf-dest-xsuaa" && /PrincipalPropagation/.test(described.enables) && /cf-dest-key/.test(described.creates));

// --- resources create --------------------------------------------------------
profiles.add({ name: "acme", api: "https://api.cf.eu10.hana.ondemand.com", user: "dev@acme", auth: "password", org: "acme-org", space: "dev", port: 4731 });

const noSession = cli(["resources", "create", "acme", "xsuaa"]);
ok("sin sesion sale con 4", noSession.status === 4);

const cfg = path.join(profiles.sessionHomeOf(profiles.get("acme")), ".cf", "config.json");
fs.mkdirSync(path.dirname(cfg), { recursive: true });
fs.writeFileSync(cfg, JSON.stringify({ logged: true, api: "https://api.cf.eu10.hana.ondemand.com", user: "dev@acme" }));

ok("pieza desconocida sale con 2", cli(["resources", "create", "acme", "hana"]).status === 2);
ok("sin piezas sale con 2", cli(["resources", "create", "acme"]).status === 2);

resetCalls();
// Se piden fuera de orden: se crean en el orden fijo (xsuaa antes que la app).
const created = cli(["resources", "create", "acme", "app", "xsuaa"]);
ok("create devuelve lo creado", created.status === 0 && created.body.created && created.body.created.length === 2);
const made = calls().map((a) => a.join(" "));
const iTarget = made.indexOf("target -o acme-org -s dev");
const iXsuaa = made.findIndex((c) => c.startsWith("create-service xsuaa application cf-dest-xsuaa -c "));
const iKey = made.indexOf("create-service-key cf-dest-xsuaa cf-dest-key");
const iPush = made.findIndex((c) => c.startsWith("push cf-dest-app -p "));
ok("apunta al space del perfil antes de crear", iTarget !== -1 && iTarget < iXsuaa);
ok("xsuaa con xs-security.json del proyecto y --wait",
	iXsuaa !== -1 && made[iXsuaa].includes(path.join(root, "xs-security.json")) && made[iXsuaa].endsWith("--wait"));
ok("y su key cf-dest-key despues", iKey > iXsuaa);
ok("la app: push sin ruta, despues enable-ssh y restart",
	iPush > iKey && /--no-route/.test(made[iPush]) && made[iPush + 1] === "enable-ssh cf-dest-app" && made[iPush + 2] === "restart cf-dest-app");
ok("no crea lo que no se pidio", !made.some((c) => c.includes("cf-dest-connectivity")));

resetCalls();
const stopped = cli(["resources", "create", "acme", "app"], { FAKE_CF_APPS: "cf-dest-app" });
const startedOnly = calls().map((a) => a.join(" ")).filter((c) => c.includes("cf-dest-app"));
ok("app que existe detenida: enable-ssh + start, sin push",
	stopped.status === 0 && startedOnly.join("|") === "app cf-dest-app|enable-ssh cf-dest-app|start cf-dest-app");

resetCalls();
const broken = cli(["resources", "create", "acme", "connectivity", "app"], { FAKE_CF_FAIL: "create-service connectivity" });
ok("si un comando falla sale con 1 y dice cual pieza", broken.status === 1 && broken.body.failed === "connectivity");
ok("y corta ahi: ni la key ni la app", !calls().some((a) => a[0] === "create-service-key" || a[0] === "push"));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} test(s) fallaron` : "\nTodos los tests pasaron");
process.exit(failed ? 1 : 0);
