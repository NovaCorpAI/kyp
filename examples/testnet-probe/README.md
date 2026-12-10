# Testnet probe

Deploys the KYP policy and an OpenZeppelin smart account on Stellar testnet, creates a payment
rule signed by an agent key and an evaluator key, and pays through it.

```bash
stellar contract build --package kyp-policy   # from the repository root
node probe.ts setup
node probe.ts pay --local                  # agent + evaluator: settles
node probe.ts pay --local --no-evaluator   # rejected, Error(Contract, #4205)
node probe.ts pay --local --amount 100     # above the 5 USD cap: rejected, #4211
node probe.ts pay                          # through the x402 facilitator (needs KYP_FACILITATOR_API_KEY)
```

Observed on testnet on 2026-12-10 with policy
`CAOLDRBWI3GIFLRGM6O2UTWD3LIG4FL4U6AHCH5KTYYMISOQ6P3XCNHH` and account
`CANFHBKWHXQWA4XWHU453CJOKL2WM5IHZQHVUHKAYKMKHWY7M3TFEQJX`: the three `--local` cases behave
as listed. The two rejections were observed in enforcing simulation. The facilitator path has
not been run yet.

Testnet only. Keys are generated locally into `.state.json`, which is ignored by git.
