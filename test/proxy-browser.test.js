/**
 * Test de lo que necesita una pagina de browser servida por el proxy
 * (por ejemplo SAP WebGUI): paths absolutos sin el prefijo de la destination
 * y cookies de sesion del backend.
 *
 * Levanta el proxy real con un `destClient` STUB y un backend falso local
 * (destination de Internet, http). No hay red hacia BTP.
 *
 * Uso:  node test/proxy-browser.test.js
 */
const http = require("http");
const { createProxyServer } = require("../lib/proxy");

let failed = 0;
function ok(label, cond) {
	console.log(`${cond ? "OK  " : "FAIL"} ${label}`);
	if (!cond) failed++;
}

// --- Backend falso: anota lo que recibe y contesta segun el path -----------
const seen = [];
const backend = http.createServer((req, res) => {
	seen.push({ url: req.url, cookie: req.headers.cookie || null });
	if (req.url.startsWith("/page")) {
		// Como el ICM de S/4: una cookie con el dominio del backend y otra con un path propio.
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"set-cookie": [
				"MYSAPSSO2=abc; path=/; domain=s4cn1pp",
				"SAP_SESSIONID_CN1_030=xyz; path=/sap/bc; HttpOnly",
				// Con User-Agent de Chrome el ICM agrega SameSite=None sin Secure.
				"saplbCN1=cn1ci02_CN1_00; path=/; HttpOnly; SameSite=None",
				"other=1; Secure; SameSite=None; path=/"
			]
		});
		return res.end("<html><script src=\"/sap/public/app.js\"></script></html>");
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ url: req.url }));
});

const resolveCalls = [];
const stub = {
	resolve: async (name) => {
		resolveCalls.push(name);
		if (name !== "WEB") throw new Error(`La destination \`${name}\` no existe en este subaccount.`);
		return {
			config: { Name: name, URL: `http://127.0.0.1:${backend.address().port}`, Authentication: "NoAuthentication", ProxyType: "Internet" },
			authTokens: []
		};
	}
};
const auth = { configured: false, reason: "sin xsuaa", status: () => ({ configured: false }), getUserToken: async () => null };
const ctx = { destClient: stub, connectivity: null, connTokenProvider: null, connectivityNote: "", cfTarget: {} };

function call(port, path, cookie) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path, headers: cookie ? { cookie } : {} }, (res) => {
			let body = "";
			res.on("data", (c) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode, cookies: res.headers["set-cookie"] || [], body }));
		});
		req.on("error", reject);
		req.end();
	});
}

backend.listen(0, "127.0.0.1", () => {
	const server = createProxyServer({ ctx, auth, log: () => {} });
	server.listen(0, "127.0.0.1", async () => {
		const port = server.address().port;
		try {
			// --- 1. Pagina HTML pedida con el prefijo -------------------------
			let r = await call(port, "/WEB/page?x=1");
			ok("la pagina llega al backend sin el prefijo", r.status === 200 && seen.at(-1).url === "/page?x=1");
			ok("Set-Cookie sin Domain del backend", r.cookies.some((c) => /^MYSAPSSO2=abc/.test(c) && !/domain=/i.test(c)));
			ok("Set-Cookie con Path=/ (el browser la devuelve en cualquier path)",
				r.cookies.some((c) => /^SAP_SESSIONID_CN1_030=xyz; HttpOnly; Path=\/$/.test(c)));
			ok("SameSite=None pasa a Lax (Chrome descarta None sin Secure)",
				r.cookies.some((c) => c === "saplbCN1=cn1ci02_CN1_00; HttpOnly; SameSite=Lax; Path=/"));
			ok("Secure se saca (el proxy sirve por http)", r.cookies.some((c) => c === "other=1; SameSite=Lax; Path=/"));
			ok("la pagina HTML deja la cookie de ruteo", r.cookies.some((c) => /^cf-proxy-dest=WEB; Path=\//.test(c)));

			// --- 2. Paths absolutos de la pagina, con la cookie --------------
			const browserCookie = "cf-proxy-dest=WEB; SAP_SESSIONID_CN1_030=xyz";
			r = await call(port, "/sap/public/app.js", browserCookie);
			ok("/sap/... va a la destination de la cookie con el path entero", r.status === 200 && seen.at(-1).url === "/sap/public/app.js");
			ok("el backend recibe sus cookies pero no la de ruteo", seen.at(-1).cookie === "SAP_SESSIONID_CN1_030=xyz");
			ok("una respuesta ruteada por cookie no la vuelve a poner", !r.cookies.some((c) => /^cf-proxy-dest=/.test(c)));

			resolveCalls.length = 0;
			r = await call(port, "/sap(cz1abc==)/bc/gui/x?a=b", browserCookie);
			ok("/sap(...)/ (URL con sesion) va a la destination de la cookie", r.status === 200 && seen.at(-1).url === "/sap(cz1abc==)/bc/gui/x?a=b");
			ok("un segmento que no puede ser destination no se consulta al servicio", !resolveCalls.includes("sap(cz1abc==)"));

			// --- 3. Sin cookie, como antes -----------------------------------
			r = await call(port, "/sap/public/app.js");
			ok("sin cookie de ruteo, un path sin destination sigue dando 404", r.status === 404);

			// --- 4. OData / JSON no reciben la cookie de ruteo ---------------
			r = await call(port, "/WEB/sap/opu/odata/x");
			ok("una respuesta JSON no deja cookie de ruteo", r.status === 200 && r.cookies.length === 0);

			// --- 5. Una destination real gana sobre la cookie ----------------
			r = await call(port, "/WEB/odata/y", "cf-proxy-dest=OTRA");
			ok("con prefijo de destination valido, la cookie no cambia el ruteo", r.status === 200 && seen.at(-1).url === "/odata/y");
		} catch (e) {
			ok(`sin excepciones (${e.message})`, false);
		}
		server.close();
		backend.close();
		console.log(failed ? `\n${failed} FALLARON` : "\nTodo OK");
		process.exit(failed ? 1 : 0);
	});
});
