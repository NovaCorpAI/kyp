# fystack-gate

Una compuerta de pagos delante de una billetera de [Fystack](https://fystack.io) en Stellar. La compuerta guarda la credencial de Fystack; el agente no. La compuerta le pide a la billetera que pague solo lo que un veredicto KYP válido permite.

[English version](./README.md)

Estado: construida, con 15 pruebas unitarias, y ejecutada contra el sandbox de Fystack en Stellar testnet el 2026-12-17 (ver [Ejecución en testnet](#ejecución-en-testnet)). Solo sandbox y testnet.

## Por qué

En [`examples/fystack-pay`](../../examples/fystack-pay) el agente guarda la credencial de Fystack y revisa el veredicto él mismo. Un agente que se salta la revisión igual puede pagar. La solución más fuerte es que la billetera le pregunte a KYP antes de firmar ([`apps/fystack-approver`](../fystack-approver)), pero el cofirmante de Fystack todavía no firma pagos de Stellar con la llamada de aprobación activada.

La compuerta es lo que funciona hoy: la revisión pasa a un proceso que el agente no corre, y la credencial se va con ella.

```
agente ── pago ──────▶ evaluador           guarda la política y la llave de veredictos
agente ◀── veredicto ── evaluador
agente ── veredicto ──▶ compuerta ──▶ Fystack   guarda la credencial de Fystack
```

## Qué revisa

El agente envía solo el veredicto. El destinatario y el monto se leen del cuerpo firmado del veredicto, así que el agente no puede pedir un pago distinto al que el evaluador permitió.

| Revisión | Rechazo |
|---|---|
| El cuerpo es un veredicto bien formado | `KYP_MALFORMED` |
| El hash y la firma calzan, de un evaluador que el dueño listó | `KYP_HASH_MISMATCH`, `KYP_UNTRUSTED_EVALUATOR`, ... |
| No venció, y habla de esta billetera y esta red | el código del verificador |
| La decisión es `allow` | `KYP_BLOCKED`, `KYP_HOLD_PENDING`, `KYP_HOLD_ESCROW_UNSUPPORTED` |
| El activo es uno que la compuerta tiene configurado | `ASSET_NOT_CONFIGURED` |
| El destinatario es una cuenta en la red de la billetera | `PAYEE_UNSUPPORTED` |
| El id del veredicto no pagó antes | el código del verificador |

Un veredicto, un pago: el hash del veredicto es la llave de idempotencia en Fystack, y un veredicto repetido recibe el mismo retiro de vuelta.

## API

```
POST /pay                 { "verdict": <el veredicto> }  ->  { "verdict": "<hash>", "withdrawal": { "id", "status", "autoApproved", "txHash"? } }
GET  /withdrawals/{id}    ->  el retiro como Fystack lo informa ahora
```

Los rechazos son `{ code, message, hint }`. Estado 422 cuando el veredicto no autoriza el pago, 403 cuando una política de Fystack lo niega, 429 con `Retry-After` cuando Fystack limita la frecuencia, 502 para otras fallas de Fystack.

## Ejecutar

```sh
export FYSTACK_API_KEY_SANDBOX=...          # el identificador de la llave de API
export FYSTACK_PRIVATE_KEY_FILE=/ruta/a/ed25519-private.pem
export KYP_GATE_WALLET_ID=...               # el id de la billetera en Fystack
export KYP_GATE_WALLET_ADDRESS=G...
export KYP_GATE_ASSETS='{"stellar:testnet/slip44:148":{"fystackId":"<id del activo en Fystack>","decimals":7}}'
export KYP_TRUSTED_EVALUATORS=<llave pública base64>[,<otra>]
pnpm --filter @kyp/fystack-gate start       # 127.0.0.1:8090
```

Opcionales: `KYP_GATE_NETWORK` (`stellar:testnet` por defecto, o `stellar:pubnet`), `KYP_GATE_RAIL`, `KYP_GATE_HOST`, `KYP_GATE_PORT`.

## Ejecución en testnet

`pnpm --filter kyp-fystack-pay-demo demo:gate` levanta un evaluador, la compuerta y un agente que no tiene ninguna credencial. El 2026-12-17, contra el sandbox de Fystack:

| El agente envió | La compuerta |
|---|---|
| veredicto `allow`, 1 XLM a la tienda | le pidió a Fystack: retiro `341b221d-370b-4d4e-8e18-c13d32e74eb0`; una persona lo aprobó y se liquidó en la transacción `d594cff811834a9e50722cc2434c1dd02751f6ecbd4b7ac0c11424e25f812c47` |
| veredicto `hold`, 30 XLM | rechazó, `KYP_HOLD_PENDING` |
| veredicto `block`, destinatario fuera de la política | rechazó, `KYP_BLOCKED` |
| veredicto `allow` editado para pagarle a otra dirección | rechazó, `KYP_HASH_MISMATCH` |
| ningún veredicto | rechazó, `KYP_MALFORMED` |

## Límites

- **El control está en la credencial, no en la firma.** La compuerta es el único camino para un agente que no tiene la credencial de Fystack. Otra llave de API del mismo espacio, o una persona en el panel de Fystack, no pasa por la compuerta. La llamada de aprobación del cofirmante cerraría eso; hoy no soporta Stellar.
- **Quien pueda llamar a la compuerta con un veredicto válido gatilla ese pago.** El veredicto es la autorización. La compuerta escucha en 127.0.0.1 y no autentica por su cuenta a quien llama.
- **Solo memoria.** Al reiniciar se olvida qué veredictos ya pagaron. La llave de idempotencia de Fystack igual impide que el mismo veredicto pague dos veces.
- **Una persona sigue aprobando** cada retiro en el espacio sandbox, salvo que una política de Fystack lo levante.
- **Solo XLM está probado.** Otros activos necesitan una entrada en `KYP_GATE_ASSETS`; USDC por Fystack no está probado.
- **Sin escrow.** Un `hold` con ruta de escrow se rechaza.
