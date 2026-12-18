# Aprobador de KYP para Fystack

[English](./README.md)

Un servidor para la [llamada de aprobación](https://docs.fystack.io/cosigner/approval-callback)
del cofirmante de Fystack. Con él, las partes de la llave de la billetera firman un pago en
Stellar solo cuando un veredicto KYP válido cubre ese pago exacto.

**Estado: conectado a un cofirmante real de Fystack, pero no ha decidido un pago real.** El
2026-12-17 se enlazó un cofirmante (v0.3.1, entorno de pruebas de Fystack) con este servidor, y
sus pings firmados se verificaron y respondieron. Un pago en Stellar nunca le llegó: con la
llamada de aprobación activada, el propio cofirmante se niega a firmar transacciones de Stellar.
Leer un pago y calzarlo con un veredicto está cubierto solo por las pruebas, que construyen
transacciones Stellar reales y firman veredictos reales pero simulan el pedido del cofirmante.
Ver [Probado contra un cofirmante real](#probado-contra-un-cofirmante-real).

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
| `KYP_APPROVER_DUMP_DIR` | Carpeta donde se escribe como JSON cada pedido verificado del cofirmante. Para depurar |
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

## Probado contra un cofirmante real

El 2026-12-17, con el entorno de pruebas de Fystack, un cofirmante de servidor (`cosigner-cli` y
runtime v0.3.1, los más nuevos ese día) y una billetera cofirmada `hd_mpc` en la red de prueba de
Stellar:

| Paso | Resultado |
|---|---|
| `cosigner-cli callback add` con la llave pública de este servidor | Enlazado; las huellas coincidieron |
| `PING` firmado del cofirmante | Verificado con la llave del cofirmante y respondido con `pong`; el cofirmante aceptó la respuesta |
| Creación de la llave maestra y la billetera (2 de 2: Fystack y el cofirmante) | Hecha. No se sabe si se consultó la llamada de aprobación |
| Pago de 1 XLM con la llamada activada, aprobado por una persona en Fystack | No se firmó. El retiro terminó en `FAILED`, nada llegó a la cadena y ningún pedido llegó a este servidor |
| El mismo pago con la llamada desactivada | Firmado y pagado: transacción `71830bdef3240fad305dd0098db4bcd21d9e108f88c2f45ab4d50bfb5a2d19c3` |

El registro de auditoría del cofirmante da el motivo del pago fallido:
`callback authorization failed: validate callback request: invalid signing_context verification_mode`.
El cofirmante arma el pedido antes de enviarlo, y lo que el servicio de Fystack manda para una
sesión de firma de Stellar no pasa la revisión del propio cofirmante. La documentación de Fystack
lista modos de verificación para EVM, Solana, Tron y Bitcoin, más `digest_only`, y ninguno para
Stellar.

Entonces, hoy un cofirmante de Fystack con la llamada de aprobación activada no puede firmar un
pago en Stellar, y este servidor no puede controlarlo. Eso está en el cofirmante de Fystack, no
en este servidor. Sí falla cerrado: sin aprobación no hay firma.

En Windows con Docker Desktop y WSL 2, `cosigner-cli start` no pudo entregarle la frase de
almacenamiento a su contenedor: el CLI escucha en un socket IPv6 y el puente de Docker Desktop
solo reenvía los que escuchan en IPv4. Correr el CLI con los sockets IPv6 bloqueados lo resolvió:
`systemd-run --user -t -p RestrictAddressFamilies="~AF_INET6" cosigner-cli start`.

## Límites

- Ningún pago real de Stellar ha llegado a este servidor (ver arriba). Lee la transacción de
  `signing_context.tx.raw`. No se sabe qué enviará Fystack ahí para Stellar cuando su cofirmante
  lo soporte; si es otra cosa, todos los pagos se rechazan con `TRANSACTION_NOT_PROVIDED` hasta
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
