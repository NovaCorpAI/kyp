/**
 * Signs the transactions the Trustless Work API builds, after inspecting them:
 * one contract call, sent by the signer, and (after deployment) addressed to
 * the escrow and nothing else. A hosted API never gets a signature on anything
 * it could use to move other funds of the signer.
 */
import { Address, TransactionBuilder, type Keypair } from "@stellar/stellar-sdk";

export function inspectingSigner(
  keypairs: readonly Keypair[],
  networkPassphrase: string,
  expectContract?: string,
): (unsignedXdr: string, signer: string) => string {
  const keys = new Map(keypairs.map((kp) => [kp.publicKey(), kp]));
  return (unsigned, signer) => {
    const kp = keys.get(signer);
    if (!kp) throw new Error(`no key for escrow role ${signer}`);
    const tx = TransactionBuilder.fromXDR(unsigned, networkPassphrase);
    if ("innerTransaction" in tx) throw new Error("refusing to sign a fee bump from the escrow API");
    const op = tx.operations[0];
    if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction" || tx.source !== signer || (op.source && op.source !== signer)) {
      throw new Error("refusing to sign: the escrow API returned something other than one contract call from the signer");
    }
    if (expectContract) {
      const fn = op.func;
      const target =
        fn.type === "hostFunctionTypeInvokeContract" ? Address.fromScAddress(fn.invokeContract.contractAddress).toString() : "";
      if (target !== expectContract) throw new Error(`refusing to sign: the call targets ${target || "no contract"}, not the escrow`);
    }
    tx.sign(kp);
    return tx.toXDR();
  };
}
