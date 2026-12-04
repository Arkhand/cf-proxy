"use strict";
/**
 * Contrasenas guardadas en el Administrador de credenciales de Windows, solo
 * lectura.
 *
 * Misma clave que cf-target y el launcher (`cf-target:<api>:<usuario>`): la
 * que guarda cualquiera de los dos sirve para `cf-proxy login`. Copia de la
 * lectura de cf-target/lib/credstore.js; guardar y borrar siguen siendo de
 * cf-target y del launcher.
 *
 * La contrasena nunca pasa por argv: PowerShell recibe el pedido como JSON por
 * stdin y contesta por un pipe. Node no puede llamar a advapi32 sin
 * dependencias, de ahi PowerShell + P/Invoke (~300 ms).
 *
 * CF_TARGET_CRED_BACKEND=file lee $CF_TARGET_HOME/credentials.test.json: solo
 * para tests.
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { baseDir, normalizeApi } = require("./sessions");

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CfProxyCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredRead(string target, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
}
'@
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$s = [CfProxyCred]::Read($req.target)
if ($null -eq $s) { '{"found":false}' } else { @{ found = $true; secret = $s } | ConvertTo-Json -Compress }
`;

function credKey(api, user) {
	return `cf-target:${normalizeApi(api)}:${String(user || "").trim().toLowerCase()}`;
}

/** La contrasena guardada para (api, usuario), o null si no hay o no se pudo leer. */
function getPassword(api, user) {
	const key = credKey(api, user);
	if (process.env.CF_TARGET_CRED_BACKEND === "file") {
		try {
			return JSON.parse(fs.readFileSync(path.join(baseDir(), "credentials.test.json"), "utf8"))[key] ?? null;
		} catch (e) {
			return null;
		}
	}
	if (process.platform !== "win32") return null;
	const encoded = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");
	const r = spawnSync("powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
		{ input: JSON.stringify({ target: key }), encoding: "utf8", windowsHide: true, timeout: 30000 });
	try {
		const res = JSON.parse(String(r.stdout || "").trim().split(/\r?\n/).pop());
		return res.found ? res.secret : null;
	} catch (e) {
		// Sin acceso al almacen se sigue como antes: cf pide la contrasena.
		return null;
	}
}

module.exports = { credKey, getPassword };
