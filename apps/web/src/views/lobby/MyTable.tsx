import type { SeekCard } from "@duskchess/protocol";
import { CopyButton } from "../../components/ui";
import { postOnXUrl } from "../../config/links";
import { useAction } from "../../lib/action";
import { clockText, stakeText } from "../../lib/format";
import { useTicking } from "../../lib/hooks";
import { inviteUrl } from "../../lib/route";
import { useConnection } from "../../server/context";
import { forgetStake } from "../../staked/terms";

/** A second at a time, and only the digits. */
function TimeLeft({ until }: { until: number }) {
  return (
    <span className="num muted" role="timer" aria-label="Time left">
      {useTicking(() => clockText(Math.min(600, Math.max(0, Math.floor((until - Date.now()) / 1_000))) * 1_000), 250)}
    </span>
  );
}

/** The visitor's own open table: the link to share, and how long it stays. */
export function MyTable({ seek }: { seek: SeekCard }) {
  const connection = useConnection();
  const action = useAction();
  const close = (): void =>
    action.run(async () => {
      await connection.request("seek.cancel", { seekId: seek.seekId });
      if (seek.kind === "STAKED") forgetStake(seek.stakeLux);
    });
  const url = inviteUrl(seek.code);
  const staked = seek.kind === "STAKED";
  const side = seek.side === "random" ? "random colours" : `you play ${seek.side}`;
  return (
    <section className="my-table" aria-label="Your table">
      <div className="title">
        <h2>Your table is open</h2>
        <TimeLeft until={seek.expiresAt} />
      </div>
      <p>
        <span className="num">{seek.time}</span>, {side}
        {staked ? `, ${stakeText(seek.stakeLux)} entry each` : ""}. {staked ? "Only people with this link can join." : "Anyone can sit down, or send the link to a friend."}{" "}
        The game starts by itself.
      </p>
      <div className="share">
        <input className="mono" readOnly value={url} aria-label="Link to your table" onFocus={(event) => event.target.select()} />
        <CopyButton text={url} label="Copy link" />
      </div>
      <div className="row">
        {staked ? null : (
          <a
            className="button small"
            href={postOnXUrl(`Play me in a ${seek.time} game on Dusk.Chess!`, url)}
            target="_blank"
            rel="noreferrer"
          >
            Post on X
          </a>
        )}
        <button type="button" className="small" disabled={action.busy} onClick={close}>
          Close table
        </button>
      </div>
      {action.error ? (
        <p className="error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </section>
  );
}
