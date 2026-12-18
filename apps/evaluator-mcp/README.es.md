# Revisor KYP sobre MCP

La herramienta `kyp_check_payment` de la especificación ([7.1](../../spec/kyp-v0.md)), como
servidor MCP construido con el `@modelcontextprotocol/sdk` oficial. Un agente la llama antes de
pagar y recibe un veredicto KYP firmado: `allow`, `hold` o `block`. La herramienta nunca mueve
dinero.

English: [README.md](README.md).

## Cómo correrlo

```sh
pnpm install
cd apps/evaluator-mcp
node src/main.ts keygen evaluator.seed        # muestra la llave pública; la semilla queda en el archivo
cp policy.example.json policy.json            # edítalo: tu cuenta, tus límites
KYP_EVALUATOR_SEED_FILE=evaluator.seed KYP_POLICY_FILE=policy.json node src/main.ts
```

Sirve MCP por Streamable HTTP en `http://127.0.0.1:4810/mcp` (`KYP_MCP_HOST`, `KYP_MCP_PORT`).
`KYP_EVALUATOR_ID` es el nombre con que los demás identifican al revisor, normalmente su URL.
Entrega la llave pública a quien verifica los veredictos: una tienda, un facilitador, la política
de la cuenta.

Córrelo en una máquina que el agente no controle. `node src/main.ts --stdio` existe para probar
la herramienta, pero con stdio es el anfitrión del agente quien inicia el proceso y puede leer la
llave, y una llave al alcance del agente deja sin valor todos los veredictos.

## La herramienta

Entrada: `payer`, `payee` (cuentas CAIP-10), `amount` (`{ value, asset, decimals }`, con `value`
como entero en texto, en la unidad mínima del activo), `rail` (`{ protocol, network }`) y, de forma
opcional, `offer` (la oferta de quien cobra, tal como llegó), `context` (la tarea, en palabras del
agente) y `authorization` (más abajo).

Salida: `{ decision, verdict }`, como texto y como contenido estructurado, más `authorization`
cuando el revisor agregó su firma. Verifica el veredicto
con `verifyVerdict` de `kyp-protocol`; no confíes en `decision` por sí sola.

Cuando el revisor no evalúa (un pedido mal formado, un pagador que no atiende) el resultado es un
error `{ code, message, hint }` y no hay veredicto. Eso se trata como un bloqueo.

## Cuentas inteligentes de Stellar

Con `KYP_STELLAR_ED25519_VERIFIER` (el contrato verificador Ed25519 de las cuentas) y
`KYP_STELLAR_RPC_URL` (solo lectura, para el número de ledger) definidos, la herramienta también
recibe `authorization`: `{ entry, expiration, ruleIds }`, la entrada de autorización de Soroban que
el agente firmó para el pago (XDR en base64), el ledger en que vencen sus firmas y los ids de las
reglas de contexto de la cuenta.

El revisor comprueba entonces `authorization.match`: la entrada es un `transfer(from, to, amount)`
simple sobre el contrato del activo, desde el pagador, hacia quien cobra, por el monto, sin
llamadas anidadas, y no vence después que el veredicto. Si eso falla, el veredicto es un `block`.
Si el veredicto es un `allow`, lleva `binding` (`stellar-auth`, el digest de autorización de la
cuenta) y el resultado trae la entrada con la firma del revisor agregada. La misma llave firma
veredictos y autorizaciones, así la regla de la cuenta nombra la llave en que confían los demás.
Un `hold` y un `block` no reciben firma.

[`examples/agent-mcp`](../../examples/agent-mcp/README.es.md) corre esto en testnet con un
monedero, dos tiendas y un agente real.

## La política

Un archivo JSON. El `policyHash` del veredicto es el SHA-256 de su texto exacto.

| Campo | Significado |
|---|---|
| `payers` | Cuentas por las que responde este revisor |
| `rails` | Pares `{ protocol, network }` permitidos |
| `assets` | Por activo: `decimals`, `cap` (máximo por pago) y `reviewAbove` opcional (sobre ese monto decide una persona) |
| `payees` | Lista opcional de cuentas a las que se puede pagar |

Los montos son enteros escritos como texto. Un campo que el revisor no conoce es un error, no algo
que ignora: una regla ignorada sería una regla que nadie hace cumplir.

| Resultado | Cuándo |
|---|---|
| `block` | Riel, activo o destinatario no permitido; monto sobre el tope; el pago difiere de la oferta con que llegó, o la oferta no se pudo leer; la autorización no coincide con el pago |
| `hold` (`route: "human"`) | Monto sobre `reviewAbove` y dentro del tope |
| `allow` | Todo lo demás |

## Lo que no hace

- Solo nivel 0. No verifica quién es el que cobra (nivel 1) ni juzga si el pago sirve a la tarea
  (nivel 2). De `context` solo se registra su hash.
- No tiene límites por período ni de velocidad: no guarda estado entre llamadas.
- Un `hold` todavía no tiene salida: no hay una herramienta para registrar la decisión de la
  persona y emitir el `allow` que lo reemplaza.
- Solo lee ofertas x402.
- Firma junto al agente solo `transfer` en cuentas inteligentes de OpenZeppelin con un firmante
  Ed25519 del revisor y el digest `preimage-v1`. No retiene pagos en un depósito en garantía: el
  revisor que lo hace es `apps/site/src/api/evaluator.ts`.
- El punto HTTP no tiene autenticación. Solo emite veredictos para los pagadores de la política,
  pero cualquiera que llegue al puerto puede preguntar. Ponlo detrás de tu propio control de acceso.

## Pruebas

`pnpm test`: 32 pruebas. La política sola, la herramienta llamada desde un cliente MCP con cada
veredicto comprobado por `verifyVerdict`, y el camino de la autorización: qué se firma, y cada
forma en que una autorización se rechaza.
