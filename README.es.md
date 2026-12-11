# KYP: Know Your Payment

Un protocolo abierto para revisar el pago de un agente de IA **antes** de que ocurra.

KYA (Know Your Agent) dice quién es el agente. KYP dice si este pago debe ocurrir: a quién, para
qué, bajo qué política y a qué precio.

[Read in English](README.md)

## Estado

Borrador de trabajo con una implementación de referencia. **Nada aquí está auditado.** La
especificación está en v0 y va a cambiar.

| Pieza | Estado |
| ----- | ------ |
| Especificación v0 | Borrador |
| Vectores de conformidad (`vectors/`) | 29 casos |
| Verificador y emisor en TypeScript (`packages/kyp`) | Probado contra los vectores |
| Contrato de política Soroban (`contracts/kyp-policy`) | Con pruebas unitarias, sin desplegar |
| Utilidades de la extensión x402 | Las usa el facilitador KYP de abajo |
| Facilitador KYP (`apps/facilitator`) | Servicio HTTP (`/verify`, `/settle`, `/supported`) que liquida en testnet; 30 tests |

## Probarlo

```bash
pnpm install
pnpm test              # verificador contra los vectores de conformidad
cargo test -p kyp-policy
```

## Qué es

1. **Un formato de veredicto.** Un evaluador independiente firma `allow` (permitir), `hold`
   (retener) o `block` (bloquear) para un pago exacto: pagador, beneficiario, monto, activo y
   vencimiento. Cualquiera puede verificarlo sin conexión.
2. **Un transporte.** El veredicto viaja con el pago como extensión de x402, y los agentes lo
   piden mediante una herramienta MCP estándar.
3. **Exigencia en cadena.** En Stellar, una cuenta inteligente exige la firma del evaluador sobre
   la transferencia. Sin ella, la red rechaza el pago.

KYP no dice cómo decide un evaluador. Un motor de reglas y un sistema que además verifica al
comercio y revisa la intención emiten el mismo formato, en distintos niveles de conformidad.

## La especificación

[`spec/kyp-v0.md`](spec/kyp-v0.md) (texto normativo en inglés)

## Estructura prevista

| Ruta         | Contenido                                                          |
| ------------ | ------------------------------------------------------------------ |
| `spec/`      | La especificación y los esquemas JSON                              |
| `vectors/`   | Vectores de prueba que toda implementación debe pasar              |
| `contracts/` | Contrato de política Soroban para cuentas inteligentes de OpenZeppelin |
| `packages/`  | Verificador en TypeScript y utilidades de la extensión x402        |
| `examples/`  | Demos de punta a punta                                             |

## Principios

- Sin custodia. Las llaves del evaluador firman declaraciones y nunca guardan fondos.
- Montos enteros en unidades mínimas. Sin punto flotante.
- Sin token y sin comisión en el protocolo.
- Agnóstico del evaluador. Quien verifica elige en quién confía.

## Licencia

Código: Apache-2.0 (ver `LICENSE`). Texto de la especificación en `spec/`: CC BY 4.0.

Iniciado por NovaCorpAI SpA. Se reciben contribuciones e implementaciones independientes.
