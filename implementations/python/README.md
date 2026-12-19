# KYP verifier in Python

[Español](README.es.md)

A second implementation of the verifier of `spec/kyp-v0.md`, in one file. It exists to answer one
question: can the specification be implemented from its text alone?

## How it was written

An AI model wrote `kyp_verify.py` on 2026-12-19 with access to two files only: the specification
and its JSON Schema. It did not see the TypeScript verifier in `packages/kyp`, the conformance
vectors or their expected results.

- On its first run it passed 32 of the 33 vectors that existed that day.
- A comparison on 60 more signed cases found nine where the two implementations gave different
  answers. Each one was a place where the specification was silent or said something the
  reference did not do: the exact moment a verdict expires, whether a block is reported before or
  after the payment is compared, which code a verdict with no validity window gets, and a date
  that does not exist (30 February), which the reference accepted.
- The specification was amended (sections 4.1, 4.3, 4.4, 4.8 and 6), the reference stopped
  accepting impossible dates, six vectors were added, and this file was updated to the amended
  text by the maintainer. Both implementations now pass the 39 vectors and agree on the 60 cases.

This is evidence that the text can be implemented, not a review by a third party. Nobody outside
the project has reviewed the specification.

## Run it

Python 3.10 or newer and the `cryptography` package, which does the Ed25519 verification.

```bash
pnpm conformance:python
```

The command reads one JSON request on stdin and writes one JSON answer on stdout. Section 6.1 of
the specification states both request kinds.

It is a verifier for the conformance vectors, not a library: it has no packaging and no API
promise.
