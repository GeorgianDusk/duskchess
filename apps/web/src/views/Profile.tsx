/**
 * The name and the portrait that other players see, which the server keeps, and the look of the site, its boards and its
 * pieces, which stays in this browser and applies at once.
 */
import { validateHandle, type AvatarId } from "@duskchess/protocol";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { MiniBoard } from "../board/MiniBoard";
import { Piece, usePreloadedPieces } from "../board/pieces";
import { BOARDS, chooseLooks, PIECE_SETS, THEME_PAIRINGS, useLooks } from "../board/theme";
import { Avatar, AVATARS } from "../components/Avatar";
import { Icon } from "../components/icons";
import { Badge, Field, Steady } from "../components/ui";
import { useAction } from "../lib/action";
import { dealNames } from "../lib/names";
import { chooseSiteTheme, SITE_THEMES, useSiteTheme } from "../lib/site-theme";
import { ApiError } from "../server/api";
import { useConnection, useServer } from "../server/context";

const shortAccount = (account: string): string => (account.length > 14 ? `${account.slice(0, 6)}…${account.slice(-6)}` : account);
const isGeorge = (handle: string): boolean => handle.toLowerCase().replace(/[ _-]/g, "") === "george";

function AvatarPicker({ value, handle, onChange }: { value: AvatarId | null; handle: string; onChange: (avatar: AvatarId | null) => void }) {
  const id = useId();
  const options = [...AVATARS, { id: null, label: "No avatar", subtitle: "Your initials" }];
  return (
    <fieldset className="avatars" role="radiogroup" aria-labelledby={id}>
      <legend id={id}>Avatar</legend>
      <div>
        {options.map((option) => (
          <label key={option.id ?? "none"} title={option.subtitle}>
            <input
              type="radio"
              name={id}
              value={option.id ?? "none"}
              aria-label={option.id ? option.label : "No avatar (initials)"}
              checked={value === option.id}
              onChange={() => onChange(option.id)}
            />
            <Avatar avatar={option.id} handle={handle} size="lg" />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** After 1. e4 e5 2. Nf3 Nc6 3. Bb5, so pieces of both sides stand on both kinds of squares. */
const RUY_LOPEZ = "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3";

function Pick<T extends string>(props: {
  legend: string;
  className: string;
  options: readonly Readonly<{ id: T; label: string; tagline?: string }>[];
  value: T;
  onChange: (id: T) => void;
  picture: (id: T) => ReactNode;
}) {
  const id = useId();
  const tagline = props.options.find((option) => option.id === props.value)?.tagline;
  return (
    <fieldset className={`pick ${props.className}`}>
      <legend>{props.legend}</legend>
      {tagline ? <p className="hint">{tagline}</p> : null}
      <div>
        {props.options.map((option) => (
          <label key={option.id} title={option.tagline}>
            <input type="radio" name={id} value={option.id} checked={props.value === option.id} onChange={() => props.onChange(option.id)} />
            {props.picture(option.id)}
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const SETS = PIECE_SETS.map(({ id }) => id);

function Appearance() {
  const theme = useSiteTheme();
  const { board, pieces } = useLooks();
  // Every set, so the preview changes in the same moment as the choice.
  usePreloadedPieces(...SETS);
  const id = useId();
  /** Counts the choices, so a second one shows the word again for its full time. */
  const [applied, setApplied] = useState(0);
  useEffect(() => {
    if (!applied) return;
    const timer = setTimeout(() => setApplied(0), 2_000);
    return () => clearTimeout(timer);
  }, [applied]);
  const choose = (apply: () => void): void => {
    apply();
    setApplied((n) => n + 1);
  };
  return (
    <section className="looks card" aria-labelledby={id}>
      <div className="looks-head">
        <h2 id={id}>Appearance</h2>
        <p className="saved" role="status">
          {applied ? "Applied" : ""}
        </p>
        <p className="hint">Saved in this browser.</p>
      </div>
      <Pick
        legend="Site theme"
        className="themes"
        options={SITE_THEMES}
        value={theme}
        onChange={(next) =>
          // The board and the pieces that go with it come along. Below, either one can be changed again.
          choose(() => {
            chooseSiteTheme(next);
            chooseLooks(THEME_PAIRINGS[next]);
          })
        }
        picture={(each) => (
          <span className="theme-swatch" data-theme={each} aria-hidden="true">
            <b>Aa</b>
            <i />
          </span>
        )}
      />
      <div className="looks-board">
        <MiniBoard fen={RUY_LOPEZ} label="Preview of your board" />
        <Pick
          legend="Board theme"
          className="boards"
          options={BOARDS}
          value={board}
          onChange={(next) => choose(() => chooseLooks({ board: next }))}
          picture={(each) => (
            <span className="swatch" data-board={each} aria-hidden="true">
              <i className="light" />
              <i className="dark" />
              <i className="dark" />
              <i className="light" />
            </span>
          )}
        />
      </div>
      <Pick
        legend="Piece style"
        className="sets"
        options={PIECE_SETS}
        value={pieces}
        onChange={(next) => choose(() => chooseLooks({ pieces: next }))}
        picture={(each) => (
          <span className="pair-of-pieces" data-board={board} aria-hidden="true">
            <i className="dark">
              <Piece color="white" type="n" set={each} />
            </i>
            <i className="light">
              <Piece color="black" type="q" set={each} />
            </i>
          </span>
        )}
      />
    </section>
  );
}

export function Profile() {
  const connection = useConnection();
  const { session } = useServer();
  const action = useAction();
  const input = useRef<HTMLInputElement>(null);
  // Undefined until the visitor changes it. Until then the form shows what the server says.
  const [typed, setTyped] = useState<string>();
  const [picked, setPicked] = useState<AvatarId | null>();
  const [refused, setRefused] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [deal] = useState(dealNames);
  /** The last name from the dice, and how often they were rolled, so each roll turns them again. */
  const [rolled, setRolled] = useState({ name: "", times: 0 });

  const name = typed ?? session?.handle ?? "";
  const savedAvatar = session?.avatar ?? null;
  const avatar = picked === undefined ? savedAvatar : picked;
  // Only the server knows which accounts are George's, so it decides for everyone who signed in.
  const check = validateHandle(name, { allowGeorge: session?.account != null });
  const loading = session === null && typed === undefined;
  const error = !check.ok && !loading ? check.reason : refused;
  const changed = session !== null && (name.trim() !== session.handle || avatar !== savedAvatar);

  const edited = (): void => {
    setSaved(false);
    setRefused(null);
    action.clear();
  };
  const roll = (): void => {
    edited();
    const next = deal(name, session?.handle ?? "");
    setTyped(next);
    setRolled(({ times }) => ({ name: next, times: times + 1 }));
  };
  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (!check.ok || !changed) return;
    const { handle } = check;
    edited();
    action.run(async () => {
      try {
        await connection.updateProfile({ handle, avatar });
      } catch (reason) {
        if (!(reason instanceof ApiError) || reason.code !== "BAD_REQUEST" || !isGeorge(handle)) throw reason;
        setRefused("That name isn’t available for this account. Choose another display name.");
        input.current?.focus();
        return;
      }
      // Anything that was changed while this was on its way is still waiting to be saved.
      setTyped((now) => (now === undefined || now.trim() === handle ? undefined : now));
      setPicked((now) => (now === avatar ? undefined : now));
      setSaved(true);
    });
  };

  return (
    <div className="profile-page">
      <form className="profile card" onSubmit={save}>
        <h1>Profile</h1>

        <section className="profile-preview" aria-label="Preview">
          <Avatar avatar={avatar} handle={name} size="lg" />
          <div>
            <p className="profile-name">{name.trim() || (loading ? "Loading…" : "Your name")}</p>
            {session ? (
              session.account ? (
                <Badge tone="accent">
                  <span title={session.account}>Dusk Wallet {shortAccount(session.account)}</span>
                </Badge>
              ) : (
                <Badge>Guest</Badge>
              )
            ) : null}
          </div>
        </section>

        <Field label="Display name" hint="3–20 characters (letters, numbers, spaces, _ or -)." error={error}>
          {(ids) => (
            <div className="name-row">
              <input
                {...ids}
                ref={input}
                value={name}
                autoComplete="off"
                autoCapitalize="words"
                spellCheck={false}
                onChange={(event) => {
                  edited();
                  setTyped(event.target.value);
                }}
              />
              <button type="button" className="icon-button" aria-label="Random chess name" title="Suggest a chess name" onClick={roll}>
                <span key={rolled.times} className={rolled.times ? "dice rolls" : "dice"}>
                  <Icon name="dice" />
                </span>
              </button>
              <span className="sr" aria-live="polite">
                {rolled.name}
              </span>
            </div>
          )}
        </Field>

        <AvatarPicker
          value={avatar}
          handle={name}
          onChange={(next) => {
            edited();
            setPicked(next);
          }}
        />

        <div className="profile-save">
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy || !changed || !check.ok}>
              <Steady or="Save profile">{action.busy ? "Saving…" : "Save profile"}</Steady>
            </button>
            <p className="saved" role="status">
              {saved ? "Profile saved" : ""}
            </p>
            {session ? null : <p className="reconnecting">Connecting to the game server…</p>}
          </div>
          {action.error ? (
            <p className="error-text" role="alert">
              {action.error}
            </p>
          ) : null}
          <p className="hint">Changes show immediately at your open tables and in live games.</p>
        </div>
      </form>
      <Appearance />
    </div>
  );
}
