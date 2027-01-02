// Signs one contract call in the holder's browser wallet (EIP-1193, for example MetaMask). The key never leaves the wallet.
export const walletAvailable = () => typeof window.ethereum?.request === "function";

/** @param tx { chainId, from, to, data } prepared by the server. Resolves to the transaction hash. */
export async function signInWallet(tx) {
  if (!walletAvailable()) throw new Error("No wallet was found in this browser. Open this page in a browser with the holder's wallet.");
  const ask = async (method, params) => {
    try {
      return await window.ethereum.request({ method, params });
    } catch (e) {
      const err = new Error(
        e?.code === 4001
          ? "The request was declined in the wallet. Nothing was moved."
          : `The wallet reported: ${e?.message || "unknown error"}`
      );
      err.code = e?.code;
      throw err;
    }
  };
  const accounts = await ask("eth_requestAccounts");
  const from = (accounts || []).find((a) => a.toLowerCase() === tx.from.toLowerCase());
  if (!from) throw new Error(`Connect the holder's wallet ${tx.from}. The connected account cannot sign for this holder.`);
  const chainId = `0x${tx.chainId.toString(16)}`;
  if (Number(await ask("eth_chainId")) !== tx.chainId) {
    try {
      await ask("wallet_switchEthereumChain", [{ chainId }]);
    } catch (e) {
      if (String(e?.message || "").includes("4902") || e?.code === 4902) {
        throw new Error(`Your wallet does not have network ${tx.chainId} added yet. Add it in your wallet settings and try again.`);
      }
      throw e;
    }
    if (Number(await ask("eth_chainId")) !== tx.chainId) throw new Error(`Switch the wallet to network ${tx.chainId} and try again.`);
  }
  // With chainId the wallet itself refuses when the network changes between the check above and the signature.
  return ask("eth_sendTransaction", [{ from, to: tx.to, data: tx.data, chainId }]);
}
