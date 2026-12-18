# fystack-pay

Un agente que paga desde una billetera de [Fystack](https://fystack.io) en Stellar, y le pregunta a KYP antes de cada pago.

[English version](./README.md)

## Qué muestra

Tres pagos desde una misma billetera MPC de Fystack en la red de prueba de Stellar:

| Pago | Veredicto de KYP | Llega a Fystack |
|---|---|---|
| 1 XLM a la tienda | `allow` | Sí, se crea el retiro |
| 30 XLM a la tienda (sobre la línea de revisión de 20 XLM) | `hold` | No |
| 1 XLM a una dirección fuera de la política | `block` | No |

Dos procesos, dos juegos de llaves:

- `evaluator.ts` tiene la política y la llave que firma veredictos. No tiene credencial de Fystack.
- `agent.ts` tiene la credencial de Fystack. No puede firmar un veredicto, y solo llama a Fystack después de que `verifyVerdict` devuelve `allow` para el pago exacto que va a hacer.

El hash del veredicto se envía como llave de idempotencia a Fystack, así que un veredicto produce como máximo un retiro.

## Lo mismo, con la credencial fuera del agente

`gate-demo.ts` corre tres procesos: el evaluador, [`apps/fystack-gate`](../../apps/fystack-gate/README.es.md) con la credencial de Fystack, y un agente que no tiene nada. El agente solo puede entregarle un veredicto a la compuerta. También prueba con un veredicto editado y sin veredicto; ambos se rechazan.

```sh
pnpm --filter kyp-fystack-pay-demo demo:gate
```

## Cómo correrlo

Se necesita un espacio de trabajo en el sandbox de Fystack con Stellar Testnet habilitada, una clave API del tipo "par de claves del cliente" (Ed25519) y una billetera con fondos.

```sh
export FYSTACK_API_KEY_SANDBOX=...        # el identificador de la clave API
export FYSTACK_PRIVATE_KEY_FILE=/ruta/a/ed25519-private.pem
pnpm install
pnpm --filter kyp-fystack-pay-demo demo
```

El id de la billetera, su dirección y la dirección de la tienda son constantes al inicio de `demo.ts`; `policy.json` debe nombrar el mismo pagador y el mismo destinatario.

## Verificado en la red de prueba (2026-12-16)

Dos pagos de 1 XLM salieron de la billetera de Fystack hacia la tienda y quedaron liquidados en la red de prueba de Stellar:

- `6783630616b3a3fabee1396d709d8eb2545d44e8158dff87bb7e461271343b7a` (el que creó esta demo)
- `0fb82b7be030eb638c4e637a3904525b7362b8a246ecb36bed58bdea2ca9b8dd`

## Límites

- **La billetera no conoce a KYP.** El control vive en el agente. Quien tenga la credencial de Fystack puede llamar a Fystack directo y saltárselo. `gate-demo.ts` la cierra para el agente moviendo la credencial a `apps/fystack-gate`. Cerrarla en la billetera requiere una billetera cofirmada cuyo cofirmante le pregunte a KYP; ver `apps/fystack-approver`.
- **Una persona aprobó cada pago.** El espacio de trabajo del sandbox exige una aprobación humana por retiro. Una política de Fystack puede levantar eso para una clave API dada; este ejemplo no la configura.
- **Solo XLM.** USDC a través de Fystack no está probado aquí.
- **`hold` con ruta de custodia no está soportado**: el agente devuelve `KYP_HOLD_ESCROW_UNSUPPORTED`.
- Solo sandbox y red de prueba. Esta carpeta no tiene tests.
