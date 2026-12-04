#!/usr/bin/env node
/**
 * cf-proxy - consola de administracion.
 *
 * Arranca, lista y detiene proxies, siempre desde un perfil guardado (una
 * subcuenta de cliente). Las corridas quedan en segundo plano y registradas
 * en ~/.cf-proxy/runs, asi que cualquier terminal, la ventana del launcher o
 * una IA en otro chat ven lo mismo, y `start` de un perfil que ya corre
 * devuelve su URL en vez de levantarlo otra vez.
 *
 * Con --json cada comando imprime UN objeto JSON ({ok:true,...} o
 * {ok:false, code, error}): es lo que usan el launcher y las skills.
 *
 * Comandos:
 *   profiles list
 *   profiles add --name N --api URL --org O --space S [--title T] [--user U]
 *                [--auth sso|password] [--port N|auto] [--tunnel] [--login]
 *                [--create-keys] [--no-open]
 *   profiles edit <p> [mismos flags]          (el nombre no se cambia)
 *   profiles save                              alta o edicion con el JSON por stdin (launcher)
 *   profiles remove <p>
 *   login <p>                                  login en el CF_HOME del perfil; con auth password usa
 *         [--sso-passcode X | --password-stdin]   la contrasena guardada (cf-target/launcher) si hay,
 *                                              si no la pide cf en la terminal
 *   targets <p>                                orgs/spaces que ve la sesion del perfil
 *   start <p> [--no-open] [--timeout 180]      arranca en segundo plano (idempotente)
 *   stop <p>
 *   ps                                         corridas vivas: titulo, usuario, org/space, puerto, health
 *   status [<p>]                               igual que ps, o una sola
 *   logs <p> [-f]
 *   tunnels list                               tuneles a servicios del space (p.ej. PostgreSQL)
 *   tunnels add --name N --profile P --service <instancia> [--port N|auto] [--app A]
 *   tunnels edit <t> [mismos flags]            (el nombre no se cambia)
 *   tunnels remove <t>
 *   tunnels start <t> [--timeout 180]          localhost:<puerto> -> host del servicio (idempotente)
 *   tunnels stop <t>
 *   tunnels logs <t> [-f]
 *   cf <p> -- <args de cf>                     `cf` con la sesion del perfil (deploy, undeploy...)
 *   resources create <p> <pieza>...            crea piezas propias sueltas: xsuaa, connectivity, app
 *                                              (las que /__health lista en `missing`)
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const cf = require("../lib/cf");
const profiles = require("../lib/profiles");
const runs = require("../lib/runs");
const sessions = require("../lib/sessions");
const targetfile = require("../lib/targetfile");
const tunnels = require("../lib/tunnels");
const resources = require("../lib/resources");
const credstore = require("../lib/credstore");

/**
 * cf de este comando en una copia privada de la sesion del perfil. Al salir
 * (process.exit incluido) devuelve los tokens renovados; replace (login) pisa
 * la sesion compartida entera, solo si el comando termino bien.
 */
function useSession(p, { replace = false } = {}) {
	const run = sessions.openRun(profiles.sessionHomeOf(p));
	cf.configure({ cfHome: run.home });
	process.on("exit", (code) => {
		try {
			// Un login que fallo (o que dejo otro usuario) no llega a la sesion compartida.
			if (!(replace && code !== 0)) sessions.writeBack(run, { replace });
		} finally {
			sessions.closeRun(run);
		}
	});
	return run;
}

const SERVER = process.env.CF_PROXY_SERVER || path.join(__dirname, "..", "server.js");
const TUNNEL_SCRIPT = process.env.CF_PROXY_TUNNEL || path.join(__dirname, "..", "tunnel.js");
const { EXIT } = runs;

// ============================================================================
// Argumentos: posicionales, --flag valor, --flag, --no-flag. Todo lo que va
// despues de `--` pasa intacto (para `cf <p> -- ...`).
// ============================================================================
const argv = process.argv.slice(2);
const dashdash = argv.indexOf("--");
const own = dashdash === -1 ? argv : argv.slice(0, dashdash);
const rest = dashdash === -1 ? [] : argv.slice(dashdash + 1);

const positional = [];
const flags = {};
for (let i = 0; i < own.length; i++) {
	const a = own[i];
	if (a === "-f") {
		flags.follow = true;
	} else if (a.startsWith("--no-")) {
		flags[a.slice(5)] = false;
	} else if (a.startsWith("--")) {
		const next = own[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags[a.slice(2)] = next;
			i++;
		} else {
			flags[a.slice(2)] = true;
		}
	} else {
		positional.push(a);
	}
}
const JSON_OUT = flags.json === true;

// ============================================================================
// Salida: humana o JSON, con codigos de salida estables
// ============================================================================
function done(payload, human) {
	if (JSON_OUT) {
		console.log(JSON.stringify({ ok: true, ...payload }));
	} else if (human) {
		human();
	}
	process.exit(0);
}

function die(code, error, extra = {}) {
	if (JSON_OUT) {
		console.log(JSON.stringify({ ok: false, code, error, ...extra }));
	} else {
		console.error(`ERROR: ${error}`);
		if (extra.hint) console.error(extra.hint);
		if (extra.tail) console.error("\n--- ultimas lineas del log ---\n" + extra.tail);
	}
	process.exit(code);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readStdin() {
	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (c) => (data += c));
		process.stdin.on("end", () => resolve(data));
	});
}

/** Perfil existente o corte con USAGE. `strict`: ademas tiene que poder arrancar. */
function requireProfile(name, strict) {
	if (!name) die(EXIT.USAGE, "Falta el nombre del perfil.", { hint: "Ver: cf-proxy profiles list" });
	const p = profiles.get(name);
	if (!p) die(EXIT.USAGE, `No existe el perfil ${name}.`, { hint: "Ver: cf-proxy profiles list" });
	if (strict && p.problems.length) {
		die(EXIT.USAGE, `El perfil ${name} no puede arrancar: ${p.problems.join("; ")}.`, { problems: p.problems });
	}
	return p;
}

function tailLines(file, count = 20) {
	try {
		return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).slice(-count).join("\n");
	} catch (e) {
		return "";
	}
}

// ============================================================================
// profiles
// ============================================================================
/** Flags de la linea de comandos -> campos del perfil. Solo los que vinieron. */
function profileFields() {
	const out = {};
	for (const k of ["name", "title", "api", "user", "auth", "org", "space"]) {
		if (typeof flags[k] === "string") out[k] = flags[k];
	}
	if (flags.port !== undefined) out.port = flags.port === "auto" ? "auto" : Number(flags.port);
	const f = {};
	if (flags.tunnel !== undefined) f.tunnel = flags.tunnel !== false;
	if (flags.login !== undefined) f.login = flags.login !== false;
	if (flags["create-keys"] !== undefined) f.create_keys = flags["create-keys"] !== false;
	if (flags.open !== undefined) f.open_browser = flags.open !== false;
	if (Object.keys(f).length) out.flags = f;
	return out;
}

async function cmdProfiles() {
	const sub = positional[1] || "list";
	try {
		if (sub === "list") {
			const list = profiles.load();
			return done({ profiles: list }, () => {
				if (!list.length) return console.log("No hay perfiles. Crear uno: cf-proxy profiles add --name ... --api ... --org ... --space ...");
				for (const p of list) {
					const mark = p.problems.length ? "  !! " + p.problems.join("; ") : "";
					console.log(`${p.name.padEnd(16)} ${String(p.port).padEnd(6)} ${p.org} / ${p.space}  (${p.title})${mark}`);
				}
			});
		}
		if (sub === "add" && flags["from-target"]) {
			const dir = typeof flags.dir === "string" ? flags.dir : process.cwd();
			const loaded = targetfile.loadTarget(dir);
			if (!loaded) die(EXIT.USAGE, `No hay .cf-target en ${dir} ni arriba.`);
			const t = loaded.target;
			const name = typeof flags.name === "string" ? flags.name : t.org.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
			const p = profiles.add({ name, title: typeof flags.title === "string" ? flags.title : t.org, api: t.api, user: t.user, auth: t.auth, org: t.org, space: t.space, port: flags.port ?? "auto" });
			return done({ profile: p }, () => console.log(`Perfil ${p.name} creado desde ${loaded.file} (puerto ${p.port}).`));
		}
		if (sub === "add") {
			const p = profiles.add(profileFields());
			return done({ profile: p }, () => console.log(`Perfil ${p.name} creado en el puerto ${p.port}. Siguiente: cf-proxy login ${p.name}`));
		}
		if (sub === "edit") {
			const p = profiles.edit(requireProfile(positional[2]).name, profileFields());
			return done({ profile: p }, () => console.log(`Perfil ${p.name} actualizado (puerto ${p.port}).`));
		}
		if (sub === "save") {
			// Alta o edicion de un perfil completo, con el JSON por stdin (el launcher).
			const input = JSON.parse(await readStdin());
			const exists = profiles.load().some((o) => o.name === input.name);
			const p = exists ? profiles.edit(input.name, input) : profiles.add(input);
			return done({ profile: p, created: !exists });
		}
		if (sub === "remove") {
			const p = requireProfile(positional[2]);
			const record = runs.read(p.name);
			if (record && runs.isAlive(record)) {
				die(EXIT.BUSY, `El perfil ${p.name} esta corriendo. Detenerlo primero: cf-proxy stop ${p.name}`);
			}
			profiles.remove(p.name);
			return done({ removed: p.name }, () => console.log(`Perfil ${p.name} borrado (y su sesion de cf).`));
		}
	} catch (e) {
		die(EXIT.USAGE, e.message);
	}
	die(EXIT.USAGE, `Subcomando desconocido: profiles ${sub}`);
}

// ============================================================================
// login / targets
// ============================================================================
async function cmdLogin() {
	const p = requireProfile(positional[1], false);
	useSession(p, { replace: true });
	const withTarget = p.org && p.space ? { org: p.org, space: p.space } : {};
	let failure = null;
	// La que guardaron cf-target o el launcher para este api + usuario.
	const stored = !flags["sso-passcode"] && !flags["password-stdin"] && p.auth !== "sso" && p.user
		? credstore.getPassword(p.api, p.user)
		: null;

	if (typeof flags["sso-passcode"] === "string") {
		const res = await cf.login({ api: p.api, passcode: flags["sso-passcode"], ...withTarget });
		if (!res.ok) die(EXIT.NO_SESSION, res.error);
	} else if (flags["password-stdin"]) {
		const password = (await readStdin()).replace(/\r?\n$/, "");
		const res = await cf.login({ api: p.api, user: p.user, password, ...withTarget });
		if (!res.ok) die(EXIT.NO_SESSION, res.error);
	} else if (stored) {
		const res = await cf.login({ api: p.api, user: p.user, password: stored, ...withTarget });
		if (!res.ok) {
			die(EXIT.NO_SESSION, `La contrasena guardada para ${p.user} fue rechazada (${res.error}). ` +
				`Actualizarla con \`cf-target login\` o desde el launcher.`);
		}
	} else {
		// Interactivo: `cf` pide lo que falte (contrasena, passcode SSO) en esta terminal.
		const args = ["login", "-a", p.api];
		if (p.auth === "sso") args.push("--sso");
		else if (p.user) args.push("-u", p.user);
		if (withTarget.org) args.push("-o", withTarget.org, "-s", withTarget.space);
		const code = await cf.passthrough(args);
		// Con un org inexistente `cf login` sale con error pero deja la sesion: se mira abajo.
		if (code !== 0) failure = `cf login termino con codigo ${code}.`;
	}

	// Se verifica lo que quedo, no lo que se pidio: el login pudo quedar en otro
	// org, o en ninguno si el del perfil no existe para este usuario.
	const session = await cf.checkLogin();
	if (!session.ok) die(EXIT.NO_SESSION, failure || "El login no dejo sesion.");
	if (p.user && String(session.user).toLowerCase() !== p.user.toLowerCase()) {
		die(EXIT.MISMATCH, `El login quedo como ${session.user}, pero el perfil ${p.name} es de ${p.user}. No se guardo.`);
	}

	// La sesion sirve igual: con ella se listan los orgs reales (`targets`) para
	// corregir el perfil. El arranque igual se niega si el org no existe.
	const warning = p.org && session.org !== p.org
		? `Login OK, pero el org ${p.org} del perfil no existe para ${session.user} en ${p.api}. Elegir el org correcto (cf-proxy targets ${p.name}).`
		: null;
	const passwordFrom = flags["password-stdin"] ? "stdin" : stored ? "store" : null;
	done({ profile: p.name, user: session.user, api: session.api, org: session.org, space: session.space, passwordFrom, warning },
		() => {
			console.log(`OK  ${p.name}: ${session.user} -> ${session.org || "?"} / ${session.space || "?"}`);
			if (warning) console.log(`!!  ${warning}`);
		});
}

async function cmdTargets() {
	const p = requireProfile(positional[1], false);
	useSession(p);
	const session = await cf.checkLogin();
	if (!session.ok) die(EXIT.NO_SESSION, `El perfil ${p.name} no tiene sesion.`, { hint: `cf-proxy login ${p.name}` });
	const targets = await cf.listTargets();
	done({ targets, current: { org: session.org, space: session.space, user: session.user } }, () => {
		for (const t of targets) console.log(`${t.org}: ${t.spaces.join(", ")}`);
	});
}

// ============================================================================
// start / stop
// ============================================================================
/** La corrida registrada esta lista: escuchando y respondiendo. */
async function isReady(record) {
	return Boolean(record && record.state === "listening" && (await runs.status(record)).status === "ok");
}

/** Espera a que la corrida registrada responda. null si no llega a tiempo. */
async function waitHealthy(name, deadline) {
	while (Date.now() < deadline) {
		const record = runs.read(name);
		if (await isReady(record)) {
			return record;
		}
		await sleep(500);
	}
	return null;
}

/**
 * Arranca `script` en segundo plano y espera a que su corrida (`runName`) este
 * lista. Idempotente: si ya corre, devuelve esa. Lo usan el proxy y los tuneles.
 * `stopHint`: como detenerla, para el mensaje de un proceso vivo que no responde.
 * Devuelve {record, already} o corta con die().
 */
async function launchBackground({ runName, script, scriptArgs, label, stopHint, logsHint }) {
	const deadline = Date.now() + Number(flags.timeout || 180) * 1000;

	const existing = runs.read(runName);
	if (existing && runs.isAlive(existing)) {
		const healthy = await waitHealthy(runName, deadline);
		if (healthy) return { record: healthy, already: true };
		die(EXIT.BUSY, `${label} tiene un proceso vivo (pid ${existing.pid}) que no responde.`,
			{ hint: `Detenerlo: ${stopHint}`, tail: tailLines(runs.logFile(runName)) });
	}

	// Segundo plano: proceso desacoplado, salida a archivo. Sobrevive a esta terminal.
	fs.mkdirSync(runs.runsDir(), { recursive: true });
	const logPath = runs.logFile(runName);
	const fd = fs.openSync(logPath, "w");
	const child = spawn(process.execPath, [script, ...scriptArgs, "--origin", flags.origin || "cli", "--log", logPath], {
		cwd: path.dirname(script),
		detached: true,
		windowsHide: true,
		stdio: ["ignore", fd, fd]
	});
	fs.closeSync(fd);

	let exitCode = null;
	child.on("exit", (code) => (exitCode = code === null ? EXIT.ERROR : code));
	child.unref();

	while (Date.now() < deadline) {
		if (exitCode === EXIT.BUSY) {
			// Otro `start` gano la carrera: se espera a ese.
			const winner = await waitHealthy(runName, deadline);
			if (winner) return { record: winner, already: true };
			break;
		}
		if (exitCode !== null) {
			die(exitCode, `${label} termino al arrancar.`, { tail: tailLines(logPath), log: logPath });
		}
		const record = runs.read(runName);
		if (record && record.pid === child.pid && (await isReady(record))) {
			return { record, already: false };
		}
		await sleep(500);
	}
	die(EXIT.ERROR, `${label} no respondio a tiempo. Sigue arrancando en segundo plano.`,
		{ hint: `Ver: ${logsHint}`, tail: tailLines(logPath), log: logPath });
}

async function cmdStart() {
	const p = requireProfile(positional[1], true);
	const scriptArgs = ["--profile", p.name];
	if (flags.open === false) scriptArgs.push("--no-open");

	const { record, already } = await launchBackground({
		runName: p.name,
		script: SERVER,
		scriptArgs,
		label: `cf-proxy (${p.name})`,
		stopHint: `cf-proxy stop ${p.name}`,
		logsHint: `cf-proxy logs ${p.name}`
	});
	done(
		{ already, profile: p.name, url: record.url, port: record.port, pid: record.pid, log: record.log },
		() => console.log(`${already ? "Ya estaba corriendo" : "OK"}  ${p.title}: ${record.url}  (pid ${record.pid})`)
	);
}

/** Corta una corrida (proxy o tunel) y limpia su registro. false si no corria. */
async function stopRun(runName) {
	const record = runs.read(runName);
	if (!record || !runs.isAlive(record)) {
		runs.list(); // limpia el registro muerto, si habia
		return null;
	}

	runs.killTree(record);
	for (let i = 0; i < 10 && runs.pidAlive(record.pid); i++) {
		await sleep(500);
	}
	// taskkill /F no deja correr el handler de salida: el registro se borra aca.
	const after = runs.read(runName);
	if (after && after.pid === record.pid) {
		try { fs.unlinkSync(runs.recordFile(runName)); } catch (e) { /* ya no estaba */ }
	}
	return record;
}

async function cmdStop() {
	const p = requireProfile(positional[1], false);
	const record = await stopRun(p.name);
	if (!record) {
		return done({ profile: p.name, wasRunning: false }, () => console.log(`${p.name} no estaba corriendo.`));
	}
	done({ profile: p.name, wasRunning: true, pid: record.pid }, () => console.log(`${p.name} detenido (pid ${record.pid}).`));
}

// ============================================================================
// ps / status / logs
// ============================================================================
/**
 * Estado del login de usuario (XSUAA) de una corrida, para avisar que falta
 * ANTES de que una destination PrincipalPropagation/UserTokenExchange falle.
 * null si el proxy todavia no responde.
 */
function describeLogin(record, health) {
	if (!health || !health.login) return null;
	const l = health.login;
	return {
		configured: Boolean(l.configured),
		loggedIn: Boolean(l.loggedIn),
		user: l.user ? l.user.email || l.user.name : null,
		expiresAt: l.expiresAt || null,
		url: l.configured ? `http://localhost:${record.port}${l.loginPath || "/__login"}` : null,
		// Sin XSUAA propio no hay login posible; con puerto fuera de las redirect-uris, va a fallar.
		warning: !l.configured ? l.reason || "Sin XSUAA propio en el space." : profiles.checkXsuaaPort(record.port)
	};
}

/** Texto corto del login para la tabla de `ps`. */
function loginLabel(login) {
	if (!login) return "?";
	if (!login.configured) return "no disponible";
	if (login.loggedIn) return login.user || "si";
	return login.warning ? "FALTA (puerto sin redirect)" : "FALTA";
}

async function describeRuns(only) {
	const list = runs.list().filter((r) => r.kind !== "tunnel" && (!only || r.profile === only));
	return Promise.all(list.map(async (r) => {
		const s = await runs.status(r);
		return {
			profile: r.profile,
			title: r.title,
			user: r.user,
			api: r.api,
			org: r.org,
			space: r.space,
			port: r.port,
			url: r.url,
			pid: r.pid,
			origin: r.origin,
			startedAt: r.startedAt,
			log: r.log,
			status: s.status,
			onPremise: s.health ? s.health.onPremise : null,
			login: describeLogin(r, s.health),
			// null = no se sabe (no respondio, o es un server anterior); [] = no falta nada.
			missing: s.health && Array.isArray(s.health.missing) ? s.health.missing : null
		};
	}));
}

/** Tuneles corriendo, opcionalmente solo los de un perfil. */
async function describeTunnelRuns(forProfile) {
	const list = runs.list().filter((r) => r.kind === "tunnel" && (!forProfile || r.forProfile === forProfile));
	return Promise.all(list.map(async (r) => ({
		tunnel: r.tunnel,
		profile: r.forProfile,
		service: r.service,
		host: "localhost",
		port: r.port,
		remote: r.remote || null,
		app: r.app || null,
		org: r.org,
		space: r.space,
		pid: r.pid,
		startedAt: r.startedAt,
		log: r.log,
		status: (await runs.status(r)).status
	})));
}

function printTable(rows) {
	const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
	for (const row of rows) console.log(row.map((c, i) => c.padEnd(widths[i])).join("  "));
}

async function cmdPs() {
	const only = positional[0] === "status" ? positional[1] : null;
	if (only) requireProfile(only, false);
	const list = await describeRuns(only);
	const tunnelList = await describeTunnelRuns(only);
	done({ runs: list, tunnels: tunnelList }, () => {
		if (!list.length) console.log(only ? `${only} no esta corriendo.` : "No hay proxies corriendo.");
		else printTable([["PERFIL", "TITULO", "USUARIO", "ORG / SPACE", "PUERTO", "PID", "ESTADO", "LOGIN USUARIO"]].concat(
			list.map((r) => [r.profile, r.title || "", r.user || "", `${r.org} / ${r.space}`, String(r.port), String(r.pid), r.status, loginLabel(r.login)])
		));
		if (tunnelList.length) {
			console.log("");
			printTable([["TUNEL", "PERFIL", "SERVICIO", "LOCAL", "REMOTO", "VIA APP", "PID", "ESTADO"]].concat(
				tunnelList.map((t) => [t.tunnel, t.profile, t.service, `localhost:${t.port}`, t.remote || "?", t.app || "?", String(t.pid), t.status])
			));
		}
	});
}

async function cmdLogs() {
	const p = requireProfile(positional[1], false);
	showLog(runs.logFile(p.name), p.name);
}

/** Imprime un log; con -f sigue lo que se agrega. */
function showLog(file, label) {
	if (!fs.existsSync(file)) die(EXIT.USAGE, `No hay log de ${label} todavia.`);

	process.stdout.write(fs.readFileSync(file, "utf8"));
	if (!flags.follow) process.exit(0);

	// -f: se imprime lo que se agrega. Si el archivo se trunca (nuevo start), se arranca de cero.
	let offset = fs.statSync(file).size;
	fs.watchFile(file, { interval: 500 }, (cur) => {
		if (cur.size < offset) offset = 0;
		if (cur.size === offset) return;
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(cur.size - offset);
		fs.readSync(fd, buf, 0, buf.length, offset);
		fs.closeSync(fd);
		offset = cur.size;
		process.stdout.write(buf.toString("utf8"));
	});
}

// ============================================================================
// tunnels: tuneles locales a servicios del space (p.ej. PostgreSQL)
// ============================================================================
/** Tunel existente o corte con USAGE. `strict`: ademas tiene que poder arrancar. */
function requireTunnel(name, strict) {
	if (!name) die(EXIT.USAGE, "Falta el nombre del tunel.", { hint: "Ver: cf-proxy tunnels list" });
	const t = tunnels.get(name);
	if (!t) die(EXIT.USAGE, `No existe el tunel ${name}.`, { hint: "Ver: cf-proxy tunnels list" });
	if (strict && t.problems.length) {
		die(EXIT.USAGE, `El tunel ${name} no puede arrancar: ${t.problems.join("; ")}.`, { problems: t.problems });
	}
	return t;
}

/** Flags de la linea de comandos -> campos del tunel. Solo los que vinieron. */
function tunnelFields() {
	const out = {};
	for (const k of ["name", "profile", "service", "app"]) {
		if (typeof flags[k] === "string") out[k] = flags[k];
	}
	if (flags.port !== undefined) out.port = flags.port === "auto" ? "auto" : Number(flags.port);
	return out;
}

async function cmdTunnels() {
	const sub = positional[1] || "list";
	try {
		if (sub === "list") {
			const list = tunnels.load();
			return done({ tunnels: list }, () => {
				if (!list.length) return console.log("No hay tuneles. Crear uno: cf-proxy tunnels add --name N --profile P --service <instancia> [--port N|auto]");
				for (const t of list) {
					const mark = t.problems.length ? "  !! " + t.problems.join("; ") : "";
					console.log(`${t.name.padEnd(16)} localhost:${String(t.port).padEnd(6)} ${t.profile} / ${t.service}${t.app ? ` (via ${t.app})` : ""}${mark}`);
				}
			});
		}
		if (sub === "add") {
			const t = tunnels.add(tunnelFields());
			return done({ tunnel: t }, () => console.log(`Tunel ${t.name} creado en localhost:${t.port}. Arrancar: cf-proxy tunnels start ${t.name}`));
		}
		if (sub === "edit") {
			const t = tunnels.edit(requireTunnel(positional[2]).name, tunnelFields());
			return done({ tunnel: t }, () => console.log(`Tunel ${t.name} actualizado (localhost:${t.port}).`));
		}
		if (sub === "remove") {
			const t = requireTunnel(positional[2]);
			const record = runs.read(tunnels.runName(t.name));
			if (record && runs.isAlive(record)) {
				die(EXIT.BUSY, `El tunel ${t.name} esta corriendo. Detenerlo primero: cf-proxy tunnels stop ${t.name}`);
			}
			tunnels.remove(t.name);
			return done({ removed: t.name }, () => console.log(`Tunel ${t.name} borrado.`));
		}
	} catch (e) {
		die(EXIT.USAGE, e.message);
	}

	if (sub === "start") {
		const t = requireTunnel(positional[2], true);
		const { record, already } = await launchBackground({
			runName: tunnels.runName(t.name),
			script: TUNNEL_SCRIPT,
			scriptArgs: ["--tunnel", t.name],
			label: `El tunel ${t.name}`,
			stopHint: `cf-proxy tunnels stop ${t.name}`,
			logsHint: `cf-proxy tunnels logs ${t.name}`
		});
		return done(
			{ already, tunnel: t.name, profile: t.profile, service: t.service, host: "localhost", port: record.port, remote: record.remote, app: record.app, pid: record.pid, log: record.log },
			() => console.log(`${already ? "Ya estaba corriendo" : "OK"}  ${t.name}: localhost:${record.port} -> ${t.service} (${record.remote} via ${record.app}, pid ${record.pid})`)
		);
	}
	if (sub === "stop") {
		const t = requireTunnel(positional[2], false);
		const record = await stopRun(tunnels.runName(t.name));
		if (!record) return done({ tunnel: t.name, wasRunning: false }, () => console.log(`${t.name} no estaba corriendo.`));
		return done({ tunnel: t.name, wasRunning: true, pid: record.pid }, () => console.log(`${t.name} detenido (pid ${record.pid}).`));
	}
	if (sub === "logs") {
		const t = requireTunnel(positional[2], false);
		return showLog(runs.logFile(tunnels.runName(t.name)), t.name);
	}
	die(EXIT.USAGE, `Subcomando desconocido: tunnels ${sub}`);
}

// ============================================================================
// cf <p> -- args : el wrapper
// ============================================================================
/** Comandos que no necesitan sesion (o la crean). */
const NO_SESSION_OK = ["login", "logout", "api", "auth", "version", "--version", "help", "-h", "--help", "plugins"];

async function cmdCf() {
	const p = requireProfile(positional[1], false);
	if (!rest.length) die(EXIT.USAGE, "Falta el comando de cf despues de `--`.", { hint: `Ej.: cf-proxy cf ${p.name} -- target` });

	guardDeclaredTarget(p);

	// La sesion es del usuario y la comparten cf-target y otros perfiles: no se cambia desde aca.
	if (["login", "auth", "api", "logout"].includes(String(rest[0]).toLowerCase())) {
		die(EXIT.USAGE, `\`cf ${rest[0]}\` por el wrapper cambiaria la sesion compartida.`, { hint: `Usar: cf-proxy login ${p.name}` });
	}
	useSession(p);

	// Nunca salir del org del perfil: es lo que evita repetir el incidente de BMS.
	const oi = rest.findIndex((a) => a === "-o");
	if (["target", "login"].includes(rest[0]) && oi !== -1 && rest[oi + 1] !== p.org) {
		die(EXIT.USAGE, `El perfil ${p.name} es del org ${p.org}; no se puede apuntar a ${rest[oi + 1]}. Usar el perfil de esa subcuenta.`);
	}

	const where = NO_SESSION_OK.includes(rest[0]) ? "(sin chequear sesion)" : await enterProfileSpace(p);

	// A stderr, para no ensuciar la salida de `cf` si se la redirige.
	console.error(`[cf-proxy] perfil ${p.name} -> ${where}`);
	process.exit(await cf.passthrough(rest));
}

/** Un proyecto con .cf-target declara su cuenta: el perfil no puede servir para salir de ella. */
function guardDeclaredTarget(p) {
	let declared = null;
	try {
		declared = targetfile.loadTarget(process.cwd());
	} catch (e) {
		// .cf-target invalido: lo reporta cf-target, no este wrapper.
	}
	if (declared) {
		const t = declared.target;
		const same = profiles.normalizeApi(t.api) === profiles.normalizeApi(p.api) && t.org === p.org &&
			String(t.user).toLowerCase() === String(p.user).toLowerCase();
		if (!same) {
			die(EXIT.MISMATCH, `Este proyecto declara ${t.api} / ${t.org} como ${t.user} (${declared.file}); el perfil ${p.name} es otra cuenta.`,
				{ hint: "En este proyecto: cf-target -- <args>" });
		}
	}
}

/**
 * Sesion del perfil verificada y apuntada a su org/space (useSession antes).
 * La copia es de esta corrida: el org/space del perfil se pone aca, no se
 * hereda del ultimo login (que pudo ser de otro org del mismo usuario).
 */
async function enterProfileSpace(p) {
	const session = await cf.checkLogin();
	if (!session.ok) die(EXIT.NO_SESSION, `El perfil ${p.name} no tiene sesion.`, { hint: `cf-proxy login ${p.name}` });
	if (p.user && String(session.user).toLowerCase() !== p.user.toLowerCase()) {
		die(EXIT.MISMATCH, `La sesion es de ${session.user}, el perfil ${p.name} es de ${p.user}.`, { hint: `cf-proxy login ${p.name}` });
	}
	const targeted = await cf.setTarget(p.org, p.space);
	if (!targeted.ok && targeted.expired) die(EXIT.NO_SESSION, `La sesion del perfil ${p.name} vencio.`, { hint: `cf-proxy login ${p.name}` });
	if (!targeted.ok) die(EXIT.ERROR, `No se pudo apuntar a ${p.org} / ${p.space}: ${targeted.error}`);
	return `${session.api} / ${p.org} / ${p.space}`;
}

// ============================================================================
// resources create <p> <pieza>... : piezas propias sueltas (lib/resources.js)
// ============================================================================
async function cmdResources() {
	const sub = positional[1];
	if (sub !== "create") die(EXIT.USAGE, `Subcomando desconocido: resources ${sub || ""}`.trim(), { hint: "Uso: cf-proxy resources create <p> <pieza>..." });
	const p = requireProfile(positional[2], false);
	const ids = positional.slice(3);
	const unknown = ids.filter((id) => !resources.ITEMS[id]);
	if (!ids.length || unknown.length) {
		die(EXIT.USAGE, unknown.length ? `Pieza desconocida: ${unknown.join(", ")}.` : "Falta que piezas crear.",
			{ hint: `Piezas: ${resources.ORDER.join(", ")}` });
	}
	guardDeclaredTarget(p);
	useSession(p);
	const where = await enterProfileSpace(p);
	// El progreso va a stderr cuando la salida es JSON, para que la ultima linea sea el objeto.
	const log = JSON_OUT ? (m) => console.error(m) : (m) => console.log(m);
	log(`[cf-proxy] perfil ${p.name} -> ${where}`);

	const result = await resources.create(ids, { log, run: (args) => cf.passthrough(args, { stdio: JSON_OUT ? ["ignore", 2, 2] : "inherit" }) });
	if (!result.ok) {
		die(EXIT.ERROR, `Fallo \`${result.failed.command}\` (codigo ${result.failed.code}).`, { failed: result.failed.id });
	}
	done({ created: ids }, () => console.log(`
OK  creado: ${ids.map((id) => resources.ITEMS[id].resource).join(", ")}. Reiniciar el proxy para usarlo: cf-proxy stop ${p.name} && cf-proxy start ${p.name}`));
}

// ============================================================================
const COMMANDS = {
	profiles: cmdProfiles,
	login: cmdLogin,
	targets: cmdTargets,
	start: cmdStart,
	stop: cmdStop,
	ps: cmdPs,
	status: cmdPs,
	logs: cmdLogs,
	tunnels: cmdTunnels,
	resources: cmdResources,
	cf: cmdCf
};

const command = COMMANDS[positional[0]];
if (!command) {
	const doc = fs.readFileSync(__filename, "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "");
	console.log(doc.trim());
	process.exit(positional[0] ? EXIT.USAGE : 0);
}
command().catch((e) => die(EXIT.ERROR, e.message));
