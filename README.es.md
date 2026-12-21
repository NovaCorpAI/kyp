# KYP: Know Your Payment

Un protocolo abierto para revisar el pago de un agente de IA **antes** de que ocurra.

KYA (Know Your Agent) dice quién es el agente. KYP dice si este pago debe ocurrir: a quién, para
qué, bajo qué política y a qué precio.

[Read in English](README.md)

**Demo en vivo (testnet):** <https://kyp.agentposhq.com/es>. Crea una cuenta con passkey, dale a
un agente permiso para gastar hasta 5 USD, míralo pagar, ser bloqueado, y quítale el permiso.

## La idea en un minuto

Un agente que puede pagar también puede ser engañado para pagar. KYP pone una revisión
independiente entre el agente y el dinero:

1. Antes de pagar, el agente le pregunta a un **revisor** que no controla.
2. El revisor firma un **veredicto** para ese pago exacto: `allow`, `hold` o `block`.
3. El pago solo se liquida si el veredicto viaja con él. En Stellar la propia red rechaza una
   transferencia que el revisor no firmó, y rechaza cualquier monto sobre el tope del dueño.

El dueño conserva las llaves. El agente tiene un permiso acotado que el dueño puede quitar cuando
quiera.

## Corrido en la mainnet de Stellar

> **En simple.** Esta es la prueba de que funciona con dinero real y no solo en un laboratorio. Cada fila es un intento de pago: los que dicen "liquidado" pasaron, y los que dicen "rechazado" los frenó la propia red. Los enlaces abren un explorador público donde cualquiera puede comprobarlo. Una segunda corrida, desde una cuenta creada con passkey, está descrita en Estado.

El 2026-12-14 la secuencia completa corrió en mainnet con fondos del propio dueño (6 USDC, todos de
vuelta en su billetera al terminar). **El contrato de política no está auditado.**

| Paso | Resultado | En la red |
| ---- | --------- | --------- |
| Contrato de política | desplegado | [`CDV4TB…QB2F`](https://stellar.expert/explorer/public/contract/CDV4TBUAMTG62VGGDPWLDH23YNHU5RSIEMTM46XWQMO2WGOOEOLQQB2F) |
| Cuenta inteligente, regla con tope de 5 USD | desplegada | [`CCWQOV…47TD`](https://stellar.expert/explorer/public/contract/CCWQOVMC64DN742I3UQQWBWUSA4MTWSAAIU2PCVWP2ECOI6JLYO647TD) |
| 6 USDC, sobre el tope, con veredicto `allow` | rechazado por el contrato (`#4211`) | no se envió nada |
| 1 USDC con veredicto | liquidado | [`75261be7…65d1e8`](https://stellar.expert/explorer/public/tx/75261be74d10a80eee3ecf641eb69675776e05012bd58d2f2f817a60d565d1e8) |
| 1 USDC por el facilitador x402 de KYP | liquidado | [`985349bf…9e0a80`](https://stellar.expert/explorer/public/tx/985349bf758baf7371f78cebfe9baa651db8f1f2cf87640551d3dc663c9e0a80) |
| El mismo pago enviado otra vez | rechazado (`KYP_REPLAYED`) | no se envió nada |
| 1 USDC sin la firma del revisor | rechazado por el contrato (`#4205`) | no se envió nada |
| Los 4 USDC restantes | devueltos al dueño | [`d3bec727…f6bdc2`](https://stellar.expert/explorer/public/tx/d3bec72731b7a703ed402dd936077ffea9ecd8f0c8680a3d74f1f46bd6f6bdc2) |

Los comandos, costos y direcciones están en [`examples/testnet-probe`](examples/testnet-probe/README.md)
(en inglés).

## Qué es

> **En simple.** KYP son tres cosas que calzan entre sí: una nota firmada que dice si un pago puede ocurrir, una forma de enviar esa nota junto con el pago, y un candado en la cuenta del dueño que no se abre sin ella.

1. **Un formato de veredicto.** Un revisor independiente firma `allow`, `hold` o `block` para un
   pago exacto: quién paga, a quién, monto, activo y vencimiento. Cualquiera puede verificarlo sin
   conexión con la llave pública del revisor.
2. **Un transporte.** El veredicto viaja con el pago como extensión de x402. Un agente lo pide con
   una herramienta MCP, `kyp_check_payment`.
3. **Cumplimiento en la red.** En Stellar, un contrato de política en la cuenta inteligente del
   dueño exige la firma del revisor en la transferencia y limita su valor en USD. Sin ambas cosas,
   la red rechaza el pago.

KYP no dice cómo decide un revisor. Un motor de reglas y un sistema que además verifica al comercio
y revisa la intención emiten el mismo formato, en distintos niveles de conformidad.

## Construido sobre el ecosistema Stellar

> **En simple.** KYP no reinventa lo que ya existe. Esta tabla muestra las herramientas de Stellar sobre las que se apoya y qué hace cada una.

| Pieza | Para qué | Estado |
| ----- | -------- | ------ |
| Cuentas inteligentes de OpenZeppelin (`stellar-accounts` 0.8.0) | La cuenta del dueño y sus reglas por agente | Mainnet y testnet |
| Oráculo Reflector | Valorar el pago en USD para el tope | Mainnet y testnet |
| x402 en Stellar | Llevar el veredicto junto al pago | Mainnet y testnet |
| Passkeys (`smart-account-kit`) | El dueño crea, delega y revoca con una passkey | Testnet, en la demo en vivo; mainnet, desde la consola local |
| Custodia en garantía de Trustless Work | Un veredicto `hold` envía los fondos a una garantía que una persona libera o devuelve | Testnet: por script y en la demo alojada |

## Estado

> **En simple.** Qué está terminado, qué está probado y qué falta, sin redondear hacia arriba. Si lees una sola línea: funciona y ya movió dinero real, pero nadie fuera del equipo lo ha auditado todavía.

Borrador de trabajo con una implementación de referencia. **Nada aquí está auditado.** La
especificación está en v0 y va a cambiar.

| Pieza | Estado |
| ----- | ------ |
| Especificación v0 (`spec/kyp-v0.md`) | Borrador |
| Vectores de conformidad (`vectors/`) | 35 casos, que pasan dos implementaciones |
| Verificador y emisor en TypeScript (`packages/kyp`) | 51 pruebas, incluidos todos los vectores |
| Contrato de política Soroban (`contracts/kyp-policy`) | 23 pruebas unitarias; desplegado en testnet y mainnet |
| Facilitador KYP (`apps/facilitator`) | Servicio x402 (`/verify`, `/settle`, `/supported`); 37 pruebas; liquidó en testnet y mainnet |
| Revisor sobre MCP (`apps/evaluator-mcp`) | La herramienta `kyp_check_payment` sobre un archivo de política de nivel 0; ata el veredicto y agrega la segunda firma en transferencias de cuentas inteligentes; registra los pagos retenidos para que el dueño los apruebe o rechace; 42 pruebas; liquidó en testnet desde un agente real (`examples/agent-mcp`) |
| Consola del dueño y demo alojada (`apps/site`) | En vivo sobre testnet |

Lo que falta:

- No hay auditoría ni compilación verificable que ate el contrato desplegado a este código.
- El revisor MCP es de nivel 0 y no tiene límites por período. El dueño resuelve un `hold` desde la
  línea de comandos del revisor; todavía no hay una página ni un aviso para eso. Se conectó a un
  anfitrión de agentes, Claude Code, en testnet (2026-12-18); no se probó con otro.
- Pagos retenidos en la demo alojada: retener, liberar y devolver corrieron en el servicio en
  vivo sobre testnet (2026-12-14). Desde una cuenta creada con passkey se aprobó y liberó un pago
  retenido, y otro se rechazó y se devolvió (2026-12-15).
- Las passkeys corrieron una vez en mainnet, desde la consola local del dueño (2026-12-20), con
  fondos del propio dueño y tope de 5 USD: cuenta `CCTI7IKCYPQ6SXG56VU4DAUBJUO42NVMTMQFEMU2BPO3KD3IODI2UX4T`
  creada con passkey y fondeada con 5 USDC, una regla delegada al agente, 1 USDC pagado con un
  veredicto `allow`, el agente solo rechazado (`#4205`), la regla revocada, el mismo pago rechazado
  después de revocar (`#3000`) y los 4 USDC restantes retirados por la passkey. Comisiones de red
  de toda la corrida: 0,5377744 XLM, pagadas por la operadora. Hashes en `docs/BUILDING-BLOCKS.md`.
  La demo alojada sigue en testnet, y la cuenta tiene una sola passkey y ningún firmante de
  recuperación.

## Qué se construyó y cuándo

Cada commit tiene su fecha en el historial (`git log --date=iso`). Las horas de abajo son UTC-3.

**Antes del 2026-12-14 13:00** (del 2026-12-01 al 2026-12-13, 15 commits): el borrador v0 de la
especificación, el verificador en TypeScript y los vectores de conformidad, el contrato Soroban de
política, la sonda de testnet, la compuerta del facilitador x402 y su servicio HTTP, las
retenciones en un depósito en garantía de Trustless Work, la demo con una tienda AgentPOS, y la
consola del dueño con passkey y la demo alojada en testnet.

**Desde el 2026-12-14 13:00** (`git log --since="2026-12-14T13:00:00-03:00"`):

| Fecha | Qué | Dónde |
|---|---|---|
| 12-14 | La corrida en mainnet con 6 USDC, registrada con sus transacciones | `examples/testnet-probe/README.md` |
| 12-14 | Límite de uso en la demo alojada; pagos retenidos en ella, aprobados o rechazados por el dueño | `apps/site/src/api` |
| 12-14 | El revisor como servidor MCP, herramienta `kyp_check_payment` | `apps/evaluator-mcp` |
| 12-15 | Pagos retenidos aprobados y rechazados desde una cuenta creada con passkey; guía para conectar una billetera o una tienda | `docs/` |
| 12-16 al 12-18 | Fystack: un agente que le pregunta a KYP antes de pagar, el aprobador del cofirmante y la compuerta de pagos, corridos en el sandbox de Fystack sobre testnet | `apps/fystack-approver`, `apps/fystack-gate`, `examples/fystack-pay` |
| 12-18 | La página de piezas conectadas con comprobaciones en vivo contra la red | `apps/site` |
| 12-18 | Demo de un comando desde un clon limpio, e integración continua | `examples/testnet-probe/demo.ts`, `.github/workflows/ci.yml` |
| 12-18 | El revisor MCP agrega la segunda firma al pago que permitió; el monedero de un agente, la tienda de un atacante y Claude Code como agente | `apps/evaluator-mcp/src/stellar.ts`, `examples/agent-mcp` |
| 12-18 | El dueño aprueba o rechaza un pago retenido y el agente recibe el veredicto que lo reemplaza | `apps/evaluator-mcp/src/reviews.ts` |
| 12-18 | Una página local para esas decisiones y un webhook cuando un pago queda retenido | `apps/evaluator-mcp/src/owner.ts` |
| 12-18 | JSON Schema del veredicto, un comando de conformidad para otras implementaciones y una tabla de amenazas en la especificación | `spec/schema`, `packages/kyp/scripts/conformance.ts`, `spec/kyp-v0.md` sección 9.1 |
| 12-19 | Un segundo verificador, en Python, escrito solo desde la especificación. Pasó 32 de 33 vectores en su primera corrida; las diferencias que dejó a la vista se resolvieron en la especificación y se agregaron seis vectores | `implementations/python`, `spec/kyp-v0.md`, `vectors/` |
| 12-18 | Revisión propia del contrato de política, con sus límites conocidos fijados por pruebas | `SECURITY.es.md`, `contracts/kyp-policy/src/test.rs` |

## Cómo correrlo

> **En simple.** Para desarrolladores. Dos comandos levantan una demostración completa en la red de pruebas de Stellar, con dinero de juguete. Si no programas, el sitio en vivo muestra lo mismo con botones.

Un comando, desde un clon limpio. Necesita Node 22.18 o superior, pnpm y conexión a internet.
Sin llaves, sin cuentas y sin instalar Rust.

```bash
pnpm install
pnpm demo
```

`pnpm demo` crea llaves desechables, las financia con friendbot y, en la testnet de Stellar:

1. despliega la política de KYP y una cuenta inteligente de OpenZeppelin, y agrega una regla con
   tope por activo;
2. paga 1 XLM con la firma del evaluador: se liquida;
3. paga sin el evaluador: la cuenta lo rechaza (`#4205`);
4. paga 100 XLM con un veredicto válido, sobre el tope de 5 USD del dueño: la política lo rechaza
   (`#4211`);
5. paga 1 USDC: se liquida;
6. paga 1 USDC como pago x402 por el facilitador de KYP: se liquida, y el mismo pago presentado
   otra vez es rechazado (`KYP_REPLAYED`);
7. el mismo pago sin el veredicto: rechazado (`KYP_VERDICT_MISSING`);
8. el mismo pago con un veredicto de un evaluador en el que la tienda no confía: rechazado
   (`KYP_UNTRUSTED_EVALUATOR`).

Comprueba cada resultado, imprime un enlace al explorador por cada pago liquidado y termina con
`8 of 8 steps did what KYP says they do`. Tarda cerca de un minuto y medio. El estado queda en
`examples/testnet-probe/.state.demo.json`, ignorado por git; bórralo para desplegar de cero. El
código de la política que despliega es la compilación ya instalada en testnet (hash
`1bb675ac…65fd`, la misma de mainnet); con una compilación local
(`stellar contract build --package kyp-policy`) sube la tuya.

Un segundo comando le pone un agente delante:

```bash
pnpm demo:agent            # con guion, sin modelo y sin llaves
pnpm demo:agent --claude   # más un agente real: Claude Code sin interfaz
```

El monedero de un agente llega al revisor del dueño por MCP y compra en una tienda x402 donde una
publicación intenta desviar a los agentes de IA hacia la tienda de un atacante. Nueve escenas:
permitido, bloqueado, retenido, aprobado por el dueño, rechazado por el dueño, engañado,
mintiéndole al revisor, y saltándoselo en cada tienda.
En las dos últimas la tienda y el facilitador del atacante no piden nada, y la cuenta inteligente
igual se niega. Ver [`examples/agent-mcp`](examples/agent-mcp/README.es.md).

Sin correr nada: [kyp.agentposhq.com](https://kyp.agentposhq.com/es) tiene un botón por cada pieza
conectada que le pregunta a la red pública y escribe la respuesta, y una consola del dueño en
[/es/owner](https://kyp.agentposhq.com/es/owner) donde una passkey crea la cuenta.

El resto de las pruebas:

```bash
pnpm test                  # verificador contra los vectores, facilitador, evaluador MCP, gate y aprobador de Fystack
pnpm conformance           # los vectores contra el verificador de referencia; --cmd "<comando>" para otra implementación
pnpm conformance:python    # los mismos vectores contra el verificador en Python (requiere Python 3 y el paquete cryptography)
cargo test -p kyp-policy   # en Windows usa la cadena MSVC: cargo +stable-x86_64-pc-windows-msvc
```

Los pagos retenidos en un escrow de Trustless Work, el facilitador alojado de OpenZeppelin y la
billetera de Fystack necesitan una llave de API cada uno: ver
[`examples/testnet-probe`](examples/testnet-probe/README.md) y
[`examples/fystack-pay`](examples/fystack-pay/README.es.md). Para una tienda, un facilitador, un
evaluador y un agente corriendo como procesos separados, ver
[`examples/agent-store`](examples/agent-store/README.md).

## Leer la especificación

Modelo de amenazas, qué se revisó y los límites conocidos: [`SECURITY.es.md`](SECURITY.es.md).

[`spec/kyp-v0.md`](spec/kyp-v0.md) (en inglés)

## Estructura

| Ruta | Contenido |
| ---- | --------- |
| `spec/` | La especificación |
| `vectors/` | Vectores de prueba que toda implementación debe pasar |
| `packages/kyp` | Verificador, emisor y utilidades de la extensión x402 en TypeScript (`kyp-protocol`) |
| `contracts/kyp-policy` | Contrato de política Soroban para cuentas inteligentes de OpenZeppelin |
| `apps/facilitator` | Facilitador x402 que rechaza un pago sin veredicto válido |
| `apps/evaluator-mcp` | Revisor como servidor MCP: la herramienta `kyp_check_payment` |
| `apps/fystack-approver` | Servidor de la llamada de aprobación del cofirmante de Fystack en Stellar; enlazado a un cofirmante real el 2026-12-17, que todavía no firma pagos de Stellar con la llamada activada |
| `apps/site` | El sitio público, la consola del dueño y la demo alojada |
| `apps/fystack-gate` | Compuerta de pagos delante de una billetera Fystack: guarda la credencial de Fystack y paga solo lo que un veredicto válido permite; ejecutada en la red de prueba de Stellar el 2026-12-17 |
| `examples/` | Guía de despliegue, dueño con passkey, demo de varios procesos, agente que paga desde una billetera Fystack |
| `docs/BUILDING-BLOCKS.md` | Las piezas que se pueden reutilizar por separado |
| `docs/CONNECT.es.md` | Cómo conectar una billetera o una tienda; Fystack y AgentPOS; una billetera Fystack paga en la red de prueba mediante un agente que le pregunta a KYP, falta la conexión a nivel de billetera y la de la tienda |

## Cómo se sostiene KYP

> **En simple.** El protocolo es gratis y abierto, y así se queda. El negocio es el servicio que lo
> rodea: alguien tiene que operar el revisor que firma los veredictos, y eso es lo que se cobra.

Nada de esta sección existe todavía como producto. Es el plan, escrito para que quien adopte KYP
sepa hacia dónde va.

**Gratis y abierto, siempre:** la especificación, el formato del veredicto, los verificadores, los
vectores de conformidad y el contrato de política. Nadie adopta un estándar de seguridad que no
puede leer ni verificar, y dentro del protocolo no hay token ni comisión.

**De pago, alrededor del protocolo:**

| Fuente | Qué se cobra | Quién paga |
| ------ | ------------ | ---------- |
| Revisor alojado | El servicio que emite los veredictos, con precio por veredicto en tramos de volumen y un tramo gratis | Billeteras, tiendas, empresas que operan agentes |
| Políticas avanzadas | Reglas de riesgo, listas de comercios, señales de fraude, límites por período | Empresas y fintech |
| Panel del dueño | Aprobar pagos retenidos, alertas, historial, reportes para auditoría | Equipos de finanzas y cumplimiento |
| Certificación | Un sello "compatible con KYP" para billeteras y revisores de terceros, comprobado con los vectores de conformidad | Proveedores |
| Integración | Instalar KYP en la plataforma de un cliente | Bancos, procesadoras, comercios grandes |

Tres reglas evitan que el negocio dañe al protocolo:

1. **Un veredicto cuesta lo mismo si permite, retiene o bloquea.** Un revisor que solo cobra por
   los pagos aprobados tiene un motivo para aprobar. El nuestro no.
2. **No se descuenta nada del pago.** El precio sigue el volumen que un cliente evalúa y se factura
   aparte. El dinero de un pago nunca pasa por nosotros: sin custodia y sin intermediación.
3. **Otros revisores son bienvenidos.** Un veredicto vale lo que vale la reputación de quien lo
   firma. Los revisores que compiten vuelven a KYP un estándar, y quien recibe el pago elige en
   quién confía.

## Principios

- Sin custodia. Las llaves del revisor firman declaraciones y nunca guardan fondos.
- El revisor corre en un proceso que el agente no corre.
- Montos enteros en unidades mínimas. Sin punto flotante.
- Sin token y sin comisión en el protocolo.
- Agnóstico al revisor. Quien recibe el pago elige en quién confía.

## Licencia

Código: Apache-2.0 (ver `LICENSE`). Texto de la especificación en `spec/`: CC BY 4.0.

Iniciado por NovaCorpAI SpA. Se aceptan contribuciones e implementaciones alternativas.
