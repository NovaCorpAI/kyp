# Aprobador de KYP para Fystack

[English](./README.md)

Un servidor para la [llamada de aprobación](https://docs.fystack.io/cosigner/approval-callback)
del cofirmante de Fystack. Con él, las partes de la llave de la billetera firman un pago en
Stellar solo cuando un veredicto KYP válido cubre ese pago exacto.

**Estado: construido y probado por separado. No se ha conectado a un cofirmante de Fystack.** Las
pruebas construyen transacciones Stellar reales y firman veredictos reales, pero los pedidos del
cofirmante se simulan a partir de la documentación de Fystack. Todavía no se sabe si Fystack
envía la transacción de Stellar en la forma que este servidor lee. Ver [Límites](#límites).

## Qué hace

1. Un agente le pregunta a un revisor KYP por un pago y recibe un veredicto firmado.
2. El agente presenta el veredicto aquí: `POST /kyp/verdicts` con `{ "verdict": ... }`.
3. El agente le pide el pago a la billetera Fystack.
4. Antes de firmar, el cofirmante llama a `POST /cosigner/approve`. Este servidor:
   - verifica que el pedido sea un JWT RS256 de la llave fijada del cofirmante;
   - decodifica la transacción, la vuelve a hashear y comprueba que los bytes a firmar sean esa
     transacción, en la red configurada;
   - acepta solo una transacción con exactamente un pago clásico;
   - corre `verifyVerdict` para ese pagador, destino, activo y monto.
5. Responde `approve` solo ante un `allow` válido, o ante un `hold` cuya cuenta de custodia es el
   destino. Todo lo demás es `reject`, con el motivo. Ante cualquier falla, el cofirmante no firma.

Un veredicto aprueba un solo pago. Un pedido reintentado recibe la misma respuesta.

## Correrlo

```sh
pnpm install
cd apps/fystack-approver
node src/main.ts keygen keys          # la llave RSA-4096 de este servidor; nunca se sobrescribe
cosigner-cli callback add ./keys      # CLI de Fystack: lee server-public.pem, escribe cosigner-public.pem
KYP_APPROVER_KEYS_DIR=keys KYP_TRUSTED_EVALUATORS=<llave pública del revisor> node src/main.ts
```

Escucha en `127.0.0.1:8089`, el valor que el cofirmante espera en la misma máquina.

| Variable | Significado |
|---|---|
| `KYP_APPROVER_KEYS_DIR` | Carpeta con `server-private.pem` y `cosigner-public.pem` |
| `KYP_TRUSTED_EVALUATORS` | Llaves públicas en base64, separadas por coma, de los revisores que cuentan |
| `KYP_APPROVER_NETWORK` | `stellar:testnet` (por defecto) o `stellar:pubnet` |
| `KYP_APPROVER_RAIL` | El `rail.protocol` que debe traer el veredicto. Por defecto `stellar` |
| `KYP_APPROVER_ALLOW_KEYGEN` | `1` para aprobar la creación de billeteras. Apagado por defecto |
| `KYP_APPROVER_ALLOW_RESHARE` | `1` para aprobar cambios del comité de firma. Apagado por defecto |
| `KYP_APPROVER_HOST`, `KYP_APPROVER_PORT` | Dónde escucha |

La creación de billeteras se rechaza hasta poner `KYP_APPROVER_ALLOW_KEYGEN=1`: se enciende para
crear la billetera y después se apaga.

## Cómo se nombra un pago

El veredicto tiene que describir el pago tal como este servidor lo lee de la transacción:

| Campo | Valor |
|---|---|
| `payer`, `payee.account` | `stellar:testnet:G...` |
| `amount.asset` | `stellar:testnet/asset:USDC-<emisor>`, o `stellar:testnet/slip44:148` para XLM |
| `amount.decimals` | `7` |
| `rail` | `{ "protocol": "stellar", "network": "stellar:testnet" }` |

La forma del activo es una decisión de este proyecto para los activos clásicos de Stellar. Hay
que poner los mismos textos en el archivo de política del revisor.

## Motivos de rechazo

`VERDICT_MISSING`, `TRANSACTION_NOT_PROVIDED`, `TRANSACTION_UNREADABLE`,
`TRANSACTION_NOT_SIGNED_BYTES`, `TRANSACTION_UNSUPPORTED`, `PROTOCOL_UNSUPPORTED`,
`KEYGEN_NOT_ALLOWED`, `RESHARE_NOT_ALLOWED`, `OPERATION_UNKNOWN`, y todos los códigos `KYP_*` del
verificador (`KYP_BLOCKED`, `KYP_HOLD_PENDING`, `KYP_PAYMENT_MISMATCH`, `KYP_REPLAYED`, ...).
Fystack escribe el motivo en su registro de auditoría.

## Límites

- No se ha corrido contra un cofirmante de Fystack. El formato del pedido sale de la
  documentación de Fystack, que describe transacciones de EVM, Solana, Tron y Bitcoin y no
  describe Stellar. Este servidor lee la transacción de `signing_context.tx.raw`. Si Fystack
  envía otra cosa para Stellar, todos los pagos se rechazan con `TRANSACTION_NOT_PROVIDED` hasta
  adaptarlo.
- Solo pagos clásicos. Una llamada a contrato, un pago con ruta o una transacción con varias
  operaciones se rechaza.
- Los veredictos y los que ya se usaron se guardan en memoria. Un reinicio los olvida: los que
  esperaban hay que presentarlos de nuevo, y uno usado antes del reinicio podría usarse otra vez
  hasta que venza (5 minutos con el revisor de este repositorio).
- Una sesión de firma aprobada que después falla igual consume su veredicto. Hay que pedir otro.
- `POST /kyp/verdicts` no tiene autenticación. El veredicto lo firma el revisor, así que un
  extraño solo puede presentar veredictos que el revisor emitió de verdad, pero el punto de
  entrada no debería quedar expuesto a internet tal como está.
- Quien tenga `server-private.pem` puede aprobar cualquier pago. Hay que guardarla donde el
  agente no pueda leerla. El archivo de la llave no está cifrado.
- Sin auditoría y sin límite de pedidos.

## Pruebas

```sh
pnpm --filter @kyp/fystack-approver test        # 20 pruebas
pnpm --filter @kyp/fystack-approver typecheck
```
