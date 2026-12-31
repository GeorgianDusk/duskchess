/**
 * Proves which Dusk account sits at the board (§3.5). The signature moves no funds and never decides a
 * result. The server compares every line of the signed text with its own challenge.
 */
import type { DuskWallet } from "@dusk-network/connect";
import type { SessionResponse } from "@duskchess/protocol";
import type { Api } from "./api";

export async function signIn(wallet: DuskWallet, api: Pick<Api, "challenge" | "verify">): Promise<SessionResponse> {
  const { session } = wallet.state;
  if (session.status !== "connected") throw new Error("Connect your wallet first.");
  const { account } = session.profile;
  const { domain, uri, chainId, nonce, statement, issuedAt, expiresAt } = await api.challenge();
  // The wallet refuses if it is on another chain or account than the one shown here.
  const signed = await wallet.signAuth({ domain, uri, nonce, statement, issuedAt, expiresAt, expected: { chainId, account } });
  if (signed.account !== account) throw new Error("The wallet signed with another account. Try again.");
  if (!signed.message) throw new Error("This wallet version doesn’t return the text it signed. Update Dusk Wallet.");
  return api.verify({ account, message: signed.message, signature: signed.signature });
}
