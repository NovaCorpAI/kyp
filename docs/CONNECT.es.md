# Conectar una billetera o una tienda a KYP

KYP tiene dos puntos de conexión. Quien paga le pide un veredicto a un revisor antes de pagar.
Quien cobra, o lo que firma o liquida el pago, se niega a seguir sin un veredicto válido. Todo lo
que pueda hacer una de esas dos cosas se puede conectar, sin cambios en KYP.

English: [CONNECT.md](CONNECT.md).

## Los dos puntos de conexión

| Lado | Qué se llama | Dónde está |
| ---- | ------------ | ---------- |
| Pedir un veredicto | La herramienta MCP `kyp_check_payment` | [`apps/evaluator-mcp`](../apps/evaluator-mcp/README.es.md), especificación 7.1 |
| Exigir un veredicto | `verifyVerdict` de `kyp-protocol`, o el facilitador x402 de KYP | [`packages/kyp`](../packages/kyp), [`apps/facilitator`](../apps/facilitator/README.md), especificación 6 y 7.2 |

### Pedir

Se envía `payer`, `payee`, `amount` (`{ value, asset, decimals }`, un entero en texto, en la
unidad mínima del activo), `rail` (`{ protocol, network }`) y, cuando existe, la `offer` de quien
cobra tal como llegó. Vuelve `{ decision, verdict }`.

### Qué hacer con cada decisión

| Decisión | Quien paga | Lo que firma o liquida |
| -------- | ---------- | ---------------------- |
| `allow` | Paga antes de `expiresAt` y adjunta el veredicto | Sigue si `verifyVerdict` aprueba ese pago exacto |
| `hold` | No le paga a quien cobra. Con `route: "escrow"` puede pagar solo a `hold.account` | Se niega, o liquida solo hacia `hold.account` |
| `block` | No paga | Se niega |
| Sin veredicto, un error, un veredicto vencido o que no se puede verificar | No paga | Se niega |

Tres reglas que todo conector debe cumplir:

- Verificar, no confiar. El veredicto se comprueba con `verifyVerdict` contra las llaves de
  revisor en las que se confía y contra el pago exacto. Nunca se actúa solo por el campo
  `decision`.
- Ante la duda, cerrar. Un tiempo agotado o un error del revisor es un rechazo, no un permiso.
- El revisor corre donde el agente no alcanza su llave. Un conector que inicia el revisor dentro
  del proceso del agente no conectó nada.

## Fystack

Estado: el servidor de la llamada está construido
([`apps/fystack-approver`](../apps/fystack-approver/README.es.md)) y probado con pedidos
simulados del cofirmante. El 2026-12-17 se enlazó con un cofirmante real de Fystack (v0.3.1,
entorno de pruebas): los dos intercambiaron pings firmados, pero con la llamada activada el
cofirmante se negó a firmar un pago en Stellar antes de preguntarle al servidor, así que KYP
todavía no ha decidido un pago real a nivel de billetera. El mismo pago salió con la llamada
desactivada. Detalle en el
[README del aprobador](../apps/fystack-approver/README.es.md#probado-contra-un-cofirmante-real).
El diseño de abajo sale de la documentación pública de Fystack, leída el 2026-12-15.

Una conexión más simple sí funciona hoy: [`examples/fystack-pay`](../examples/fystack-pay/README.es.md)
es un agente que primero le pregunta a KYP y llama a la API alojada de Fystack solo con `allow`.
El 2026-12-16 pagó 1 XLM desde una billetera MPC de Fystack en la red de prueba de Stellar
(transacción `6783630616b3a3fabee1396d709d8eb2545d44e8158dff87bb7e461271343b7a`), después de que
una persona aprobó el retiro en Fystack. Ahí el control vive en el agente, no en la billetera:
quien tenga la credencial de Fystack puede saltárselo.

[`apps/fystack-gate`](../apps/fystack-gate/README.es.md) cierra eso para el agente: un proceso
aparte guarda la credencial de Fystack y le pide a la billetera que pague solo lo que un veredicto
válido permite, leyendo destinatario y monto del propio veredicto. El 2026-12-17 un agente sin
credencial pagó 1 XLM a través de ella en la red de prueba de Stellar (transacción
`d594cff811834a9e50722cc2434c1dd02751f6ecbd4b7ac0c11424e25f812c47`), y un veredicto editado fue
rechazado. Otras llaves de API y el panel de Fystack no pasan por la compuerta; el diseño con
cofirmante de abajo es lo que lo cerraría en la billetera.

[Fystack](https://fystack.io) es infraestructura de billeteras MPC. Su cofirmante tiene una
[llamada de aprobación](https://docs.fystack.io/cosigner/approval-callback): antes de unirse a una
sesión de firma, el cofirmante envía un pedido firmado a un servidor que operas tú y espera un
`approve` o un `reject` firmado. Ante cualquier falla, no firma. Esa llamada es el lugar para
exigir un veredicto:

1. El agente le pregunta al revisor con `kyp_check_payment` y recibe un veredicto.
2. El agente presenta el veredicto al servidor de la llamada (`POST /kyp/verdicts`) y después le
   pide el pago a la billetera Fystack.
3. El servidor recibe el pedido SIGN, decodifica la transacción desde los bytes exactos que se
   van a firmar y corre `verifyVerdict` para ese pagador, destinatario, monto y activo.
4. Responde `approve` solo ante un `allow` válido. Todo lo demás es `reject`, con el código de
   error de KYP como motivo, que Fystack escribe en su registro de auditoría.

El resultado: las partes de la llave de la billetera no firman un pago que el revisor del dueño
no permitió.

Lo que no está resuelto:

- Stellar. La API alojada de Fystack la lista: el 2026-12-15 su `GET /api/v1/networks` público
  devolvió "Stellar Testnet" (`STELLAR_TESTNET`) en el sandbox y "Stellar" (`STELLAR_MAINNET`)
  en producción, con XLM y USDC como activos. Su página de documentación de
  [redes](https://docs.fystack.io/networks) todavía no menciona Stellar. Una billetera MPC Cloud
  del sandbox pagó XLM en la red de prueba de Stellar el 2026-12-16 (ver arriba); una
  billetera cofirmada `hd_mpc` pagó XLM el 2026-12-17 con la llamada de aprobación desactivada, y
  no pudo con ella activada. USDC no está probado.
  Fystack también publica una [`stellar-wallet`](https://github.com/fystack/stellar-wallet) de
  código abierto sobre el mismo motor MPC; lo que muestra su código está más abajo.
- El contexto de transacción documentado de la llamada no tiene un modo para Stellar. Salvo que
  el sandbox muestre otra cosa, el servidor recibiría los bytes a firmar y tendría que
  relacionarlos con la transacción por su cuenta.
- Un `hold` no tiene equivalente en la llamada, que solo aprueba o rechaza. Un pago retenido se
  rechazaría hacia la dirección de quien cobra y se aprobaría solo hacia la cuenta de custodia.

### En Stellar: `stellar-wallet`

Estado: su código se leyó el 2026-12-15 en el commit `7e96fbf`. No se corrió nada y no hay nada
construido.

- Es una billetera que alojas tú: un backend en Go, una interfaz web y tres nodos MPC (firman 2
  de 3). No llama a la API alojada de Fystack, y su código no tiene llamada de aprobación ni otro
  enganche hacia afuera.
- El lugar para exigir un veredicto está en su backend, en `TransactionService.Create`
  (`backend/internal/service/transaction.go`), después de resolver al destinatario y antes de
  construir la transacción y enviarla a los nodos. Eso significa un parche al backend, que su
  licencia Apache-2.0 permite.
- Un pago retenido tiene dónde quedar. La billetera ya guarda un pago como "solicitud de pago"
  que los demás miembros del espacio de trabajo aprueban o rechazan, y lo envía solo después de
  la aprobación. Un `hold` de KYP crearía esa solicitud; un `block` negaría el pago.
- La misma revisión tiene que repetirse cuando se envía una solicitud aprobada, porque la
  billetera reconstruye la transacción en ese momento.
- Solo conoce la testnet de Stellar, envía pagos clásicos desde una cuenta común y recibe pedidos
  de una sesión iniciada en el navegador, no de una llave de API. Un agente necesitaría una forma
  de entrar.
- El parche vive en el backend de la billetera, así que protege solo mientras el agente no pueda
  llegar directo a ese backend ni al canal de firma de los nodos.

## AgentPOS

Estado: diseñado. No está construido. AgentPOS vive en su propio repositorio y ahí no ha cambiado
nada.

[AgentPOS](https://github.com/NovaCorpAI/agentpos) convierte una tienda en un punto donde los
agentes pueden comprar, con cobro por x402. Toca a KYP por los dos lados.

- La tienda exige un veredicto. Anuncia `extensions.kyp` en su `PaymentRequired` (`required`,
  `minLevel`, las llaves de revisor en las que confía) y, o bien apunta al facilitador de KYP para
  `verify` y `settle`, o bien corre `verifyVerdict` antes de liquidar. La orden se sigue creando
  solo después de la liquidación.
- El comprador pregunta antes de firmar. El servidor MCP del comprador llama a
  `kyp_check_payment` en el revisor del dueño, con la oferta de la tienda, y adjunta el veredicto
  al pago. El revisor sigue siendo un proceso aparte, igual que el mandato: el servidor del
  comprador no tiene la llave del revisor.

En AgentPOS todo contacto con el formato de un protocolo pasa por sus adaptadores, así que ambos
cambios van ahí, detrás de un adaptador, y no directo en el código de la tienda o del comprador.

## Conectar otra cosa

Una billetera, un servicio de custodia o una procesadora de pagos se puede conectar si tiene una
de estas dos cosas:

- Un paso antes de firmar donde tu propio código puede negarse (una llamada de aprobación, un
  gancho de política, un cofirmante).
- Un paso antes de liquidar donde tu propio código puede negarse (un facilitador, un manejador de
  cobro).

Ahí se pone `verifyVerdict`, cumpliendo las tres reglas de arriba.
