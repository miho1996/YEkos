// WalletConnect: connect any mobile or desktop wallet by QR code or deep link, so the vault
// also works from an ordinary phone browser. Loaded only when the user picks WalletConnect.
import { EthereumProvider } from "@walletconnect/ethereum-provider";

let provider = null;

export async function wcProvider(projectId, chain) {
  if (provider) return provider;
  provider = await EthereumProvider.init({
    projectId,
    optionalChains: [chain.id],
    rpcMap: { [chain.id]: chain.rpc },
    showQrModal: true,
    qrModalOptions: { themeMode: "dark", themeVariables: { "--w3m-accent": "#e9e6df", "--w3m-border-radius-master": "0px" } },
    metadata: {
      name: "Merkleum",
      description: "Post-quantum vault on Robinhood Chain",
      url: location.origin,
      icons: [location.origin + "/favicon.png"],
    },
  });
  return provider;
}
