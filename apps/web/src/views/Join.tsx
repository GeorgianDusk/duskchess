/** Where a shared link lands: what the table offers, and one button. */
import type { InviteView } from "@duskchess/protocol";
import { useState } from "react";
import { useBlocks, useChain } from "../chain/context";
import { Avatar, Named } from "../components/Avatar";
import { Link } from "../components/Link";
import { Notice, Steady } from "../components/ui";
import { useAction } from "../lib/action";
import { joinerSide, potText, sideText, stakeText, TIME_NAMES, timeInWords } from "../lib/format";
import { messageOf, useLoad } from "../lib/hooks";
import { navigate } from "../lib/route";
import { ApiError } from "../server/api";
import { RequestError } from "../server/connection";
import { useConnection, useServer } from "../server/context";
import { agreeTo } from "../staked/terms";
import { WalletGate } from "../staked/WalletGate";

function Terms({ invite }: { invite: InviteView }) {
  const staked = invite.kind === "STAKED";
  return (
    <dl className="terms">
      <div>
        <dt>Time</dt>
        <dd>
          <span className="time num">{invite.time}</span> {TIME_NAMES[invite.time]}, {timeInWords(invite.time)}
        </dd>
      </div>
      <div>
        <dt>Colour</dt>
        <dd>{sideText(joinerSide(invite.side))}</dd>
      </div>
      <div>
        <dt>Mode</dt>
        <dd>
          {staked ? (
            <span className="entry-terms">
              <b>{stakeText(invite.stakeLux)} entry each</b> · {potText(invite.stakeLux)} prize
            </span>
          ) : (
            "Casual · Free"
          )}
        </dd>
      </div>
    </dl>
  );
}

export function Join({ code }: { code: string }) {
  const connection = useConnection();
  const { link, session, mine } = useServer();
  const { registry, tip } = useChain();
  const action = useAction();
  const [gone, setGone] = useState(false);
  const loaded = useLoad(
    async (): Promise<InviteView | "missing"> => {
      try {
        return await connection.api.invite(code);
      } catch (error) {
        if (error instanceof ApiError && error.code === "NOT_FOUND") return "missing";
        throw error;
      }
    },
    code,
    link
  );
  const invite = loaded.data;
  useBlocks(invite !== null && invite !== "missing" && invite.kind === "STAKED");
  const online = link === "online";

  if (!invite) {
    return (
      <section className="narrow">
        <h1>{loaded.error ? "This table can’t be loaded" : "Finding the table"}</h1>
        <p className="muted">{loaded.error ?? "One moment."}</p>
        <Link to={{ name: "home" }}>Go to the lobby</Link>
      </section>
    );
  }
  if (invite === "missing") {
    return (
      <section className="narrow">
        <h1>There’s no table with this link</h1>
        <p>Part of the link may be missing. Ask for it again, or start a game of your own.</p>
        <Link to={{ name: "home" }} className="button primary">
          Go to the lobby
        </Link>
      </section>
    );
  }

  const staked = invite.kind === "STAKED";
  const isMine = mine.has(invite.seekId) || session?.openSeek?.seekId === invite.seekId;
  const closed = gone || invite.status !== "OPEN";
  const paused = tip.status?.paused === true;

  if (closed) {
    const reopen = (): void =>
      action.run(async () => {
        await agreeTo(invite.stakeLux, () =>
          connection.createTable({
            kind: invite.kind,
            visibility: staked ? "PRIVATE" : "PUBLIC",
            time: invite.time,
            side: invite.side,
            stakeLux: invite.stakeLux,
          })
        );
        navigate({ name: "home" });
      });
    const button = (
      <button type="button" className="primary" disabled={!online || action.busy || (staked && paused)} onClick={reopen}>
        Open a new table with these settings
      </button>
    );
    return (
      <section className="narrow">
        <h1>This table has closed</h1>
        <p>
          {invite.status === "MATCHED" ? "Someone already sat down here." : "Tables stay open for ten minutes, or until their owner leaves."}{" "}
          <Named avatar={invite.avatar} handle={invite.handle} /> offered:
        </p>
        <Terms invite={invite} />
        {staked ? <WalletGate>{button}</WalletGate> : button}
        {action.error ? (
          <p className="error-text" role="alert">
            {action.error}
          </p>
        ) : null}
        <Link to={{ name: "home" }}>Go to the lobby</Link>
      </section>
    );
  }

  const join = (): void =>
    action.run(async () => {
      try {
        await agreeTo(invite.stakeLux, () => connection.request("seek.join", { code: invite.code }));
      } catch (error) {
        if (error instanceof RequestError && error.code === "SEEK_GONE") return setGone(true);
        throw new Error(messageOf(error));
      }
    });
  const label = staked ? `Join · ${stakeText(invite.stakeLux)}` : "Join the game";
  const button = (
    <button type="button" className="primary play-now" disabled={!online || action.busy || (staked && paused)} onClick={join}>
      <Steady or={label}>{action.busy ? "Joining…" : label}</Steady>
    </button>
  );
  return (
    <section className="narrow">
      {isMine ? (
        <h1>This is your own table</h1>
      ) : (
        <div className="named">
          <Avatar avatar={invite.avatar} handle={invite.handle} size="md" />
          <h1>{invite.handle} is waiting for you</h1>
        </div>
      )}
      <Terms invite={invite} />
      {isMine ? (
        <>
          <p>Send this link to someone else. The game starts when they join.</p>
          <Link to={{ name: "home" }} className="button primary">
            Go to your table
          </Link>
        </>
      ) : staked && !registry.active ? (
        <Notice tone="neutral" title="$DUSK games aren’t open yet">
          <p>You can still play casual games for free.</p>
        </Notice>
      ) : staked ? (
        <>
          {paused ? <Notice tone="warning" title="New $DUSK games are paused" /> : null}
          <WalletGate>{button}</WalletGate>
          <p className="hint">Requires {stakeText(invite.stakeLux)} + ~0.06 $DUSK gas. Approved in the next step.</p>
        </>
      ) : (
        button
      )}
      {action.error ? (
        <p className="error-text" role="alert">
          {action.error}
        </p>
      ) : null}
      {online ? null : <p className="reconnecting">Connecting to the game server…</p>}
    </section>
  );
}
