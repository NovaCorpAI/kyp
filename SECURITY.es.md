# Seguridad

KYP es un borrador de trabajo. **Nada de este repositorio ha sido auditado por un tercero.** La
especificación está en v0 y va a cambiar. No lo uses con fondos que no puedas perder. La única
corrida en mainnet (2026-12-14) usó 6 USDC de fondos propios del autor, con un tope de 5 USD por
pago.

Inglés: [SECURITY.md](SECURITY.md).

## Cómo reportar una vulnerabilidad

Usa el reporte privado de vulnerabilidades de GitHub en este repositorio ("Security" y luego
"Report a vulnerability"). No abras un issue público por algo explotable. Cuenta qué encontraste,
cómo reproducirlo y qué gana un atacante. Tendrás respuesta dentro de cinco días hábiles. No hay
recompensa.

## Qué se protege

Un agente de IA tiene una llave que puede pagar desde la cuenta de su dueño. Lo que KYP afirma es
acotado: un pago que la política del dueño no permite no pasa, **aunque el agente esté
completamente comprometido**, siempre que el agente no alcance la llave del evaluador.

| Parte | Se confía en ella para | No se confía en ella para |
| ----- | ---------------------- | ------------------------- |
| El dueño (operador) | Todo: es la raíz de autoridad de la cuenta | |
| El evaluador | Aplicar la política del dueño y cuidar su llave | Pasar el tope de la cuenta: no puede |
| El agente | Nada | Describir su pago con honestidad, preguntar antes de pagar, no tocar los pagos retenidos |
| El destinatario | Nada en el nivel 0 | Mantener el precio que cotizó, ser quien dice |
| El oráculo de precios | El precio y su fecha | |
| Un facilitador | Nada que la cuenta no vuelva a revisar | |

Las amenazas, el control que responde a cada una y el código de error que produce están en una
tabla de la especificación: [sección 9.1](spec/kyp-v0.md#91-threats-and-the-control-that-answers-each).
La misma sección lista lo que v0 no resuelve.

## Qué se revisó y cómo

| Pieza | Evidencia | Cómo correrlo |
| ----- | --------- | ------------- |
| Formato del veredicto y verificador (`packages/kyp`) | 35 vectores de verificación y 4 de canonicalización con resultado esperado fijo, que pasan el verificador de referencia y un segundo en Python escrito solo desde la especificación; el JSON Schema coincide con el verificador en todos los vectores que un esquema puede decidir | `pnpm conformance`, `pnpm conformance:python`, `pnpm --filter kyp-protocol test` |
| Evaluador (`apps/evaluator-mcp`) | Pruebas unitarias de la política, la revisión de la autorización, la segunda firma, los pagos retenidos, la página del dueño y el webhook | `pnpm --filter @kyp/evaluator-mcp test` |
| Contrato de política (`contracts/kyp-policy`) | 28 pruebas unitarias contra el host de pruebas de Soroban, incluidas las que fijan los límites de más abajo | `cargo test -p kyp-policy` |
| El camino completo, en una red | Un agente, dos tiendas (una hostil) y un facilitador en Stellar testnet; una corrida en mainnet | `pnpm demo`, `pnpm demo:agent` |

La integración continua corre las pruebas de Node, la revisión de tipos y las pruebas del contrato
en cada push.

## Revisión del contrato de política

Una revisión propia del autor, asistida por un modelo de IA, hecha el 2026-12-18 sobre
`contracts/kyp-policy/src/lib.rs` (324 líneas), contra las clases de falla que se repiten en
contratos de Soroban. No es una auditoría y no la reemplaza. El linter y el escaneo de avisos de
dependencias se corrieron y se informan más abajo; Scout, el analizador estático para Soroban,
todavía no entrega un resultado y está en "Lo que falta".

| Clase | Hallazgo |
| ----- | -------- |
| Autorización | `enforce`, `install`, `uninstall` y `set_cap` empiezan con `smart_account.require_auth()`. La configuración se guarda por `(cuenta, id de regla)`, así una cuenta no puede leer ni cambiar la de otra (`accounts_do_not_share_config`). `set_cap` es una llamada a este contrato, por lo que la regla de pagos del agente (`CallContract(<activo>)`) no puede autorizarla. |
| Quién debe firmar | El evaluador y al menos un firmante más de la regla. La cuenta le entrega a la política solo firmantes que pertenecen a la regla, sin duplicados (`stellar-accounts` 0.8.0, `get_validated_context_by_id`), así que dos entradas son dos firmantes distintos. |
| Qué se puede llamar | Solo `transfer` con exactamente tres argumentos de los tipos esperados. `approve`, `transfer_from`, `burn` y todo lo demás se rechaza, igual que un destino que no sea una dirección simple. |
| Inicialización | No hay constructor ni estado global. `install` rechaza una segunda instalación para la misma cuenta y regla, una regla que no sea `CallContract`, topes no positivos, una antigüedad de precio igual a cero y un evaluador que no sea firmante de la regla. |
| Administración y actualizaciones | No hay. No existe dueño, pausa ni `update_current_contract_wasm`. Una corrección es un despliegue nuevo que las cuentas eligen instalar. |
| Aritmética | `i128` con `checked_mul` y `checked_add`; la compilación de producción mantiene `overflow-checks`. Los decimales están acotados a 18 para el activo y para el oráculo, así que la mayor potencia de diez es 10^29. El valor en USD se redondea hacia arriba, de modo que el redondeo nunca deja pasar un pago sobre el tope. Un monto negativo y un precio no positivo se rechazan. |
| Almacenamiento y vigencia | Una entrada persistente por instalación, extendida a 30 días en cada lectura. Si se archiva tras 30 días sin uso, los pagos fallan hasta restaurarla: falla cerrado. |
| Llamadas entre contratos | Dos llamadas de solo lectura al oráculo (`lastprice`, `decimals`). El oráculo lo elige el dueño al instalar. El host impide la reentrada y `enforce` no escribe estado aparte de la vigencia. |
| Eventos | `enforce` no emite ninguno, a propósito: los facilitadores x402 rechazan un pago cuya simulación muestra cualquier evento aparte de la transferencia del token (`enforce_emits_no_events`). `install`, `set_cap` y `uninstall` sí emiten. |
| Fondos | El contrato nunca guarda fondos y no tiene ninguna función que los mueva. |

### Herramientas corridas el 2026-12-18

| Herramienta | Resultado |
| ----------- | --------- |
| `cargo clippy -p kyp-policy --all-targets -- -D warnings` | Limpio: sin advertencias. |
| `cargo audit` 0.23.0 sobre `Cargo.lock` | 2 vulnerabilidades y 11 advertencias, todas en dependencias. Lee lo que sigue antes de confiar en ese número, para bien o para mal. |
| `pnpm audit --prod` | 3 avisos moderados, todos de `css-what` bajo 8.1.0. Llega por `@agentpos/site` y su lector de páginas, que solo usan las tiendas de ejemplo en `examples/`. El verificador, el evaluador, el facilitador y las apps de Fystack no dependen de él. |

Lo que informó `cargo audit` y si llega al contrato desplegado
(`cargo tree -p kyp-policy -e normal --target wasm32v1-none`):

| Aviso | Paquete | ¿Está en el contrato desplegado? |
| ----- | ------- | -------------------------------- |
| RUSTSEC-2026-0387, variación de tiempos | `crypto-bigint` 0.5.5 | No. Viene con el host de pruebas de Soroban, que solo usa `cargo test`. |
| RUSTSEC-2026-0620, error aritmético en el backend AVX-512 | `curve25519-dalek` 4.1.3 | No. Lo mismo: solo el host de pruebas. |
| RUSTSEC-2026-0543 y RUSTSEC-2024-0436, sin mantención | `chrono`, `paste` | No. Solo host de pruebas y tiempo de compilación. |
| RUSTSEC-2026-0574 a 0582, no sólido (nueve) | `heapless` 0.8.0 | Sí, a través de `soroban-sdk` 28 y `stellar-strkey` 0.0.16, que usan su `String` y su `Vec`. Los nueve avisos tratan de `Deque`, `IndexMap`, `Spsc`, la pila de Treiber, `SortedLinkedList` y `FindMutView`, y ese código no usa ninguno. La corrección es una actualización aguas arriba a `heapless` 0.9.4, que este repositorio no puede hacer. |

Entonces, nada de lo informado se sabe alcanzable desde el contrato, y las dos vulnerabilidades
están en código que nunca corre en cadena. Esa es la lectura del autor sobre el árbol de
dependencias, no una garantía.

### Límites conocidos

Cada uno queda fijado por una prueba, para que un cambio de comportamiento se note.

1. **El tope es por pago, no por período** (`the_cap_does_not_add_up_across_payments`). Con la
   llave del evaluador robada y el agente comprometido, una cuenta se puede vaciar de a un pago
   con tope hasta que el dueño quite la regla. Deja en la cuenta del agente solo lo que puede
   perder.
2. **La segunda firma puede venir de cualquier otro firmante de la regla**
   (`evaluator_and_any_other_signer_of_the_rule_are_enough`). Mantén la regla de pagos con dos
   firmantes: el agente y el evaluador.
3. **Se confía en el oráculo para la fecha, además del precio**
   (`accepts_a_price_dated_after_the_ledger_time`). Una fuente que informa un precio bajo, o un
   precio con fecha futura, debilita el tope. Una fuente que deja de informar detiene los pagos.
4. **La política no revisa que `oracle_asset` sea el activo que la regla transfiere.** Un valor
   equivocado al instalar valora el pago con la fuente de otro activo. La consola del dueño
   instala la política solo para USDC, con la fuente de USDC.
5. **Depende de `stellar-accounts` 0.8.0**, que sus autores marcan como experimental, fijada en
   la versión exacta.
6. **La regla por defecto del dueño queda fuera de la política.** Es por diseño: la llave del
   dueño mueve fondos sin veredicto.

## Lo que falta

- Una auditoría de un tercero. No hay ninguna agendada ni financiada.
- Un resultado de Scout, el analizador estático para contratos de Soroban.
- Fuzzing o pruebas de propiedades de la valoración en USD.
- Una compilación del contrato desplegado que cualquiera pueda reproducir y calzar con este
  código (SEP-55).
- Una revisión de la superficie HTTP del evaluador por alguien distinto del autor.

## Operar un evaluador

- Córrelo en una máquina que el agente no alcance. Nunca por stdio en producción: el host del
  agente iniciaría el proceso y podría leer la llave.
- El archivo de la semilla, el archivo de revisiones y el stderr del evaluador son secretos del
  mismo rango. La página del dueño imprime su dirección, token incluido, en stderr.
- Mantén el tope de la cuenta lo bastante bajo como para sobrevivir a la pérdida de la llave del
  evaluador.
