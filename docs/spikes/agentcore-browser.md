# Spike: AgentCore Browser con Tiendanube

**Fecha:** 2026-12-08
**Resultado:** ✅ **La migración es viable**

## Lo que se probó

1. **AgentCore Browser existe en us-east-2** y responde a la API.
2. **Playwright conecta por CDP** a la URL firmada con SigV4.
3. **Navegación a internet funciona** (example.com cargó).
4. **Tiendanube admin carga sin login redirect** con las cookies de sesión existentes.

## Evidencia

```
Session loaded: 68 cookies
Starting AgentCore Browser session...
Navigating to: https://carterasmujeresdelinaje.mitiendanube.com/admin/apps/envionube/ar#/dashboard
Current URL: https://carterasmujeresdelinaje.mitiendanube.com/admin/apps/envionube/ar#/dashboard
ADMIN PANEL LOADED - session is valid!
Page text preview: InicioEstadísticasGestiónVentas758ProductosPago NubeEnvío NubeNuevoClientes3612...
```

**No hay challenge de headless.** AgentCore pasa como navegador real para Tiendanube.

## Cómo funciona

```typescript
import { Browser } from 'bedrock-agentcore/browser';
import { chromium } from 'playwright';

const client = new Browser({ region: 'us-east-2' });
await client.startSession();
const { url, headers } = await client.generateWebSocketUrl();
const browser = await chromium.connectOverCDP(url, { headers });
const context = await browser.newContext({ storageState });
const page = await context.newPage();
await page.goto('https://tienda.mitiendanube.com/admin/...');
```

## Dependencias agregadas

- `@aws-sdk/client-bedrock-agentcore`
- `@aws-sdk/signature-v4`
- `@aws-sdk/credential-provider-node`
- `@aws-sdk/hash-node`
- `bedrock-agentcore` (SDK oficial de TypeScript)

## Lo que queda por probar

- **Latencia real del flujo de 40 pasos** desde us-east-2 a Tiendanube
- **Tiempo de inicio de sesión** (cold start de AgentCore)
- **Costo real** por sesión (facturación por tiempo activo)
- **Live view para la renovación de sesión** (login 2FA)

## Conclusión

**El camino está libre para migrar a AWS.** El worker Lambda puede usar Playwright + AgentCore Browser exactamente como usa Chromium local hoy. La sesión de Tiendanube se inyecta como cookies y funciona.

## Actualización: el flujo real corre en Lambda (W4)

El worker desplegado ejecutó `runDryRun` completo con el executor real:

```
Loaded 68 cookies
Browser session started
Admin panel loaded, session valid
Dry run stopped at summary (dryrun-004); create button present: true
Duration: 30,053 ms (init 685 ms)
```

- **30 s** de punta a punta, con margen de sobra para el timeout de 300 s.
- El dry-run **no escribió intento ni outcome**: la tabla quedó en 0.
- El botón de crear estaba presente y **no se clickeó**.

La latencia del flujo de creación (click + detalle) se mide cuando el operador
autorice un envío real.
