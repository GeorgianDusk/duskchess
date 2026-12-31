/** Writes `public/licences.txt`, the notices that ship with the app. Run it after changing a dependency. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { licenceText, resolvePackages, WEB } from "./dependencies.ts";

export const NOTICES = join(WEB, "public/licences.txt");

const PIECES = [
  ["pixel", "Chess pieces \"Pixel '96\" by Dusk.Chess contributors (Apache-2.0)"],
  ["cburnett", "Chess pieces by Colin M.L. Burnett (BSD-3-Clause)"],
  ["chessnut", "Chess pieces \"Chessnut\" by Alexis Luengas (Apache-2.0)"],
  ["neon", "Chess pieces \"Cyber Vector\" by Dusk.Chess contributors (Apache-2.0)"],
  ["spatial", "Chess pieces \"Spatial\" by Maurizio Monge (MIT)"],
  ["fantasy", "Chess pieces \"Fantasy\" by Maurizio Monge (MIT)"],
] as const;

export function notices(): string {
  const rule = "=".repeat(78);
  const part = (title: string, body: string): string => `${rule}\n${title}\n${rule}\n\n${body}\n`;
  const pieces = PIECES.map(([set, title]) =>
    part(title, readFileSync(join(WEB, "public/pieces", set, "LICENSE"), "utf8").replaceAll("\r\n", "\n").trim())
  );
  const packages = resolvePackages({ dev: false })
    .filter((p) => !p.workspace)
    .map((p) => {
      const text = licenceText(p.dir);
      if (!text) throw new Error(`${p.name} has no licence file to pass on`);
      return part(`${p.name} ${p.version} (${p.licence})`, text);
    });
  return [
    "Dusk.Chess: licences of the work it includes.\n",
    ...pieces,
    ...packages,
  ].join("\n");
}

if (process.argv[1] === import.meta.filename) writeFileSync(NOTICES, notices());
