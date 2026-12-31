import type { AvatarId } from "@duskchess/protocol";
import type { ReactNode } from "react";
import { APP_BASE } from "../config/contracts";

export const AVATARS: readonly Readonly<{ id: AvatarId; label: string; subtitle: string }>[] = [
  { id: "elf", label: "Elven Ranger", subtitle: "Woodland archer" },
  { id: "dwarf", label: "Mountain Dwarf", subtitle: "Mountain smith" },
  { id: "wizard", label: "Grey Wizard", subtitle: "Wandering mage" },
  { id: "halfling", label: "Meadow Halfling", subtitle: "Hearth & road wanderer" },
  { id: "ent", label: "Ancient Treant", subtitle: "Forest guardian" },
];

/** Relative to the app's folder, like the pieces. */
export const avatarUrl = (avatar: AvatarId): string => `${APP_BASE}avatars/${avatar}.jpg`;

/** The first letter or digit of the first two words: "Guest 1000" is G1. */
export const initialsOf = (handle: string): string =>
  (handle.match(/[\p{L}\p{N}]+/gu) ?? [])
    .slice(0, 2)
    .map((word) => [...word][0]!.toUpperCase())
    .join("") || "?";

const PIXELS = { sm: 24, md: 32, lg: 64 } as const;

/** Decorative: it always stands beside the name it belongs to, so a screen reader skips it. */
export function Avatar({ avatar, handle, size = "sm" }: { avatar: AvatarId | null | undefined; handle: string; size?: keyof typeof PIXELS }) {
  if (!avatar) {
    return (
      <span className={`avatar ${size}`} aria-hidden="true">
        {initialsOf(handle)}
      </span>
    );
  }
  return (
    <img className={`avatar ${size}`} src={avatarUrl(avatar)} width={PIXELS[size]} height={PIXELS[size]} alt="" aria-hidden="true" draggable={false} />
  );
}

/** A small portrait and the name it belongs to, kept on one line together. */
export const Named = ({ avatar, handle, children }: { avatar: AvatarId | null | undefined; handle: string; children?: ReactNode }) => (
  <span className="named">
    <Avatar avatar={avatar} handle={handle} />
    <b>{children ?? handle}</b>
  </span>
);
