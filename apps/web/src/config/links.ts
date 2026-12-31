/** Outside addresses, kept away from everything the recovery page imports. */
export const explorerTxUrl = (hash: string): string =>
  `https://explorer.testnet.dusk.network/transactions/transaction/?id=${encodeURIComponent(hash)}`;

/** Opens X with a post to edit. Nothing is posted until the person does it there. */
export const postOnXUrl = (text: string, url: string): string =>
  `https://x.com/intent/post?${new URLSearchParams({ text, url })}`;

/** Where this browser gets the Dusk Wallet extension. Everything that isn't Firefox can use the Chrome one, or none. */
export function duskWalletExtension(userAgent: string = navigator.userAgent): Readonly<{ url: string; label: string }> {
  return /Firefox\//i.test(userAgent) && !/Seamonkey\//i.test(userAgent)
    ? { url: "https://addons.mozilla.org/en-US/firefox/addon/dusk-wallet/", label: "Get it for Firefox" }
    : { url: "https://chromewebstore.google.com/detail/gcbboponngpmioapekmkajmffefaacld", label: "Get it here" };
}
