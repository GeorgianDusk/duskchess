/** The two steps before a staked seat: connect a wallet, then prove the account with one signature. */
import type { ReactNode } from "react";
import { useChain } from "../chain/context";
import { WalletButton } from "../components/Frame";
import { Long, Steady } from "../components/ui";
import { duskWalletExtension } from "../config/links";
import { useAction } from "../lib/action";
import { useConnection, useServer } from "../server/context";
import { signIn } from "../server/login";

/** True once the connected account is the one the server knows. */
export function useSignedIn(): boolean {
  const { account } = useChain();
  const { session } = useServer();
  return account !== null && session?.account === account;
}

/** Shows `children` to someone who is signed in, and the step that is missing to everyone else. */
export function WalletGate({ children }: { children: ReactNode }) {
  const { wallet, account } = useChain();
  const signedIn = useSignedIn();
  const { session } = useServer();
  const connection = useConnection();
  const action = useAction();
  if (signedIn) return children;
  const extension = duskWalletExtension();
  return (
    <div className="gate stack">
      {account ? (
        <>
          <p>
            {session?.account ? "Switch to" : "Sign in with"} <Long value={account} copy={false} />
          </p>
          <button
            type="button"
            className="primary"
            disabled={action.busy || !session}
            onClick={() => action.run(() => signIn(wallet, { challenge: connection.api.challenge, verify: connection.verify }))}
          >
            <Steady or="Sign in with your wallet">{action.busy ? "Check your wallet…" : "Sign in with your wallet"}</Steady>
          </button>
          <p className="hint">Free. No $DUSK leaves your wallet.</p>
        </>
      ) : (
        <>
          <p>
            Needs the Dusk Wallet extension (
            <a href={extension.url} target="_blank" rel="noreferrer">
              {extension.label}
            </a>
            ).
          </p>
          <WalletButton />
        </>
      )}
      {action.error ? (
        <p className="error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </div>
  );
}
