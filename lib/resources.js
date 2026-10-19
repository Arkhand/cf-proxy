/**
 * PASO 7 - Recursos propios que le faltan al space para tener TODO andando.
 *
 * El proxy arranca con lo que encuentre (reutiliza destination/connectivity de
 * otras apps), pero hay funciones que solo andan con piezas propias:
 *
 *   - xsuaa        : login de usuario (PrincipalPropagation, OAuth2UserTokenExchange).
 *                    No se puede reutilizar: tiene que aceptar redirect a localhost.
 *   - connectivity : destinations OnPremise (Cloud Connector).
 *   - app          : salto de red para el tunel `cf ssh` al Connectivity Proxy,
 *                    que desde una PC no es alcanzable directo.
 *
 * Este modulo dice cuales faltan (server.js lo publica en /__health) y sabe
 * crear cada una suelta, con los mismos nombres que mta.yaml, para que un
 * deploy posterior del .mtar las adopte en vez de duplicarlas.
 */
const path = require("path");
const cf = require("./cf");
const { OWN } = require("./discover");

const ROOT = path.join(__dirname, "..");

/**
 * Que es cada pieza, que habilita y que crea. El launcher muestra estos textos
 * tal cual: la explicacion vive en un solo lugar.
 */
const ITEMS = {
	xsuaa: {
		resource: OWN.xsuaa,
		enables: "Login de usuario: destinations PrincipalPropagation y OAuth2UserTokenExchange.",
		creates: `Instancia ${OWN.xsuaa} (xsuaa, plan application, con xs-security.json) y su key ${OWN.key}.`,
		commands: () => [
			["create-service", "xsuaa", "application", OWN.xsuaa, "-c", path.join(ROOT, "xs-security.json"), "--wait"],
			["create-service-key", OWN.xsuaa, OWN.key]
		]
	},
	connectivity: {
		resource: OWN.connectivity,
		enables: "Destinations OnPremise (a través del Cloud Connector).",
		creates: `Instancia ${OWN.connectivity} (connectivity, plan lite) y su key ${OWN.key}.`,
		commands: () => [
			["create-service", "connectivity", "lite", OWN.connectivity, "--wait"],
			["create-service-key", OWN.connectivity, OWN.key]
		]
	},
	app: {
		resource: OWN.sshApp,
		enables: "Túnel SSH automático al Connectivity Proxy: sin él, las OnPremise no llegan desde la PC.",
		creates: `App ${OWN.sshApp} (Node, 128 MB, sin ruta, con SSH habilitado). No sirve tráfico. ` +
			"Si ya existe pero está detenida (la trial apaga las apps), solo se arranca.",
		// Detenida: alcanza con arrancarla, sin volver a subir el codigo.
		// Nueva: mismos parametros que el modulo de mta.yaml; enable-ssh necesita
		// un restart para que la instancia que ya arranco lo tome.
		commands: async () => ((await cf.appExists(OWN.sshApp))
			? [["enable-ssh", OWN.sshApp], ["start", OWN.sshApp]]
			: [
				["push", OWN.sshApp, "-p", path.join(ROOT, "cf-dest-app"), "-m", "128M", "-k", "256M", "-i", "1",
					"--no-route", "-u", "process"],
				["enable-ssh", OWN.sshApp],
				["restart", OWN.sshApp]
			])
	}
};

/** Orden fijo para mostrar y crear. */
const ORDER = ["xsuaa", "connectivity", "app"];

/**
 * Cuales faltan, a partir de lo que vio el arranque.
 *
 * - xsuaa: si no se encontro el propio.
 * - connectivity: si no hay ninguna instancia usable (propia o ajena).
 * - app: si on-premise no anda y no esta la app propia corriendo. Si on-premise
 *   anda (tunel por otra app, o se corre dentro de CF) no hace falta.
 */
function missing({ hasXsuaa, hasConnectivity, onPremise, startedApps = [] }) {
	const out = [];
	if (!hasXsuaa) out.push("xsuaa");
	if (!hasConnectivity) out.push("connectivity");
	if (!onPremise && !startedApps.includes(OWN.sshApp)) out.push("app");
	return out;
}

/** La forma que sale en /__health: id + textos para mostrar. */
function describe(ids) {
	return ids.map((id) => ({ id, resource: ITEMS[id].resource, enables: ITEMS[id].enables, creates: ITEMS[id].creates }));
}

/**
 * Crea las piezas pedidas, en orden, con la sesion ya apuntada al space del
 * perfil (cf.configure + setTarget los hace quien llama). Corta en el primer
 * comando que falla: seguir dejaria la mitad de una pieza (p.ej. sin key).
 * Devuelve { ok, failed?: { id, command } }.
 */
async function create(ids, { log = console.log, run = cf.passthrough } = {}) {
	for (const id of ORDER.filter((i) => ids.includes(i))) {
		log(`\n== ${ITEMS[id].resource} ==`);
		for (const args of await ITEMS[id].commands()) {
			log(`> cf ${args.join(" ")}`);
			const code = await run(args);
			if (code !== 0) {
				return { ok: false, failed: { id, command: `cf ${args.join(" ")}`, code } };
			}
		}
	}
	return { ok: true };
}

module.exports = { ITEMS, ORDER, missing, describe, create };
