---
name: bms-login-chain
description: Cadena de login de usuario en BMS-BLD (XSUAA -> IAS ahskrmsqr -> Siteminder) y cómo diagnosticar cuando aparece el form de IAS
metadata:
  type: project
---

Login de usuario en BMS-BLD (perfil `BMS`, puerto 3102):
XSUAA `bms-bld.authentication.us10` -> chooser con un solo link "BMS Siteminder"
(origin `sap.custom`) -> IAS `ahskrmsqr.accounts.ondemand.com`, app "SAP BTP subaccount BLD"
-> debería reenviar a Siteminder (IdP corporativo de BMS).

2026-11-05: IAS empezó a mostrar su propio form (E-Mail + Password) en vez de reenviar
a Siteminder. Reproducido siguiendo los redirects con node desde `/__login`; el
cf-proxy no interviene después de XSUAA, así que es config del IAS del cliente.

**Why:** evita buscar el bug en `lib/auth.js` cuando el cambio es del lado de BMS.
**How to apply:** si vuelve a pasar, seguir la cadena de redirects; si el último 200
es `ahskrmsqr.../oauth2/authorize` con form local, escalar al admin de IAS de BMS
(app "SAP BTP subaccount BLD" -> Conditional Authentication / Default IdP).
