# Verificador de KYP en Python

[English](README.md)

Una segunda implementación del verificador de `spec/kyp-v0.md`, en un solo archivo. Existe para
responder una pregunta: ¿se puede implementar la especificación leyendo solo su texto?

## Cómo se escribió

Un modelo de IA escribió `kyp_verify.py` el 2026-12-19 con acceso a dos archivos: la
especificación y su JSON Schema. No vio el verificador en TypeScript de `packages/kyp`, ni los
vectores de conformidad, ni sus resultados esperados.

- En su primera corrida pasó 32 de los 33 vectores que existían ese día.
- Una comparación con 60 casos firmados adicionales encontró nueve en que las dos
  implementaciones respondían distinto. Cada uno era un punto donde la especificación callaba o
  decía algo que la referencia no hacía: el instante exacto en que un veredicto expira, si un
  bloqueo se informa antes o después de comparar el pago, qué código recibe un veredicto sin
  ventana de validez, y una fecha que no existe (30 de febrero), que la referencia aceptaba.
- Se corrigió la especificación (secciones 4.1, 4.3, 4.4, 4.8 y 6), la referencia dejó de aceptar
  fechas imposibles, se agregaron seis vectores, y quien mantiene el repositorio actualizó este
  archivo al texto corregido. Hoy las dos implementaciones pasan los 39 vectores y coinciden en
  los 60 casos.

Esto es evidencia de que el texto se puede implementar, no una revisión de un tercero. Nadie
fuera del proyecto ha revisado la especificación.

## Cómo correrlo

Python 3.10 o superior y el paquete `cryptography`, que hace la verificación Ed25519.

```bash
pnpm conformance:python
```

El comando lee una solicitud JSON por la entrada estándar y escribe una respuesta JSON por la
salida estándar. La sección 6.1 de la especificación describe los dos tipos de solicitud.

Es un verificador para los vectores de conformidad, no una biblioteca: no tiene empaquetado ni
promesa de API.
