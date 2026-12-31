/** §2.8: what Dusk.Chess is built from, and the notices that have to travel with it. Knows no server. */
import { PIECE_SETS, type PieceSetId } from "../board/theme";
import { Long } from "../components/ui";

export const PIECES: readonly Readonly<{ id: PieceSetId; name: string; author: string; licence: string; url: string | null }>[] = [
  { id: "pixel", name: "Pixel '96", author: "Dusk.Chess contributors", licence: "Apache-2.0", url: null },
  { id: "cburnett", name: "Cburnett", author: "Colin M.L. Burnett", licence: "BSD-3-Clause", url: "https://commons.wikimedia.org/wiki/Category:SVG_chess_pieces/Standard_transparent" },
  { id: "chessnut", name: "Chessnut", author: "Alexis Luengas", licence: "Apache-2.0", url: "https://github.com/LexLuengas/chessnut-pieces" },
  { id: "neon", name: "Cyber Vector", author: "Dusk.Chess contributors", licence: "Apache-2.0", url: null },
  { id: "spatial", name: "Spatial", author: "Maurizio Monge", licence: "MIT", url: "https://github.com/maurimo/chess-art" },
  { id: "fantasy", name: "Fantasy", author: "Maurizio Monge", licence: "MIT", url: "https://github.com/maurimo/chess-art" },
];

const BSD_3 = `Copyright © Colin M.L. Burnett

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of The author nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY The author AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL The author AND CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

type Part = Readonly<{
  name: string;
  version: string;
  licence: string;
  url: string;
  use: string;
  /** The typefaces come in packages with names of their own. */
  packages?: readonly string[];
}>;

export const LICENSED: readonly Part[] = [
  { name: "chess.js", version: "1.4.0", licence: "BSD-2-Clause", url: "https://github.com/jhlywa/chess.js", use: "Chess rules. Copyright © 2025, Jeff Hlywa" },
  { name: "@dusk-network/connect", version: "0.7.1", licence: "MIT", url: "https://github.com/dusk-network/app-core", use: "Dusk Wallet connection" },
  { name: "@dusk-network/dusk-node", version: "0.2.0", licence: "MPL-2.0", url: "https://github.com/dusk-network/app-core", use: "Reading the Dusk chain" },
  { name: "@dusk-network/contracts", version: "0.1.1", licence: "MPL-2.0", url: "https://github.com/dusk-network/app-core", use: "Contract drivers" },
  { name: "React", version: "19.3.1", licence: "MIT", url: "https://github.com/facebook/react", use: "The interface. Copyright © Meta Platforms, Inc. and affiliates" },
  { name: "Zod", version: "4.6.7", licence: "MIT", url: "https://github.com/colinhacks/zod", use: "Message checks. Copyright © Colin McDonnell" },
  { name: "IBM Plex Sans and Mono", version: "Fontsource 5.2", licence: "OFL-1.1", url: "https://github.com/IBM/plex", use: "Type. Copyright © IBM Corp., with Reserved Font Name “Plex”", packages: ["@fontsource/ibm-plex-mono", "@fontsource/ibm-plex-sans"] },
  { name: "Oxanium", version: "Fontsource 5.3", licence: "OFL-1.1", url: "https://github.com/sevmeyer/oxanium", use: "Type in Arcade ’96. Copyright 2019 The Oxanium Project Authors", packages: ["@fontsource/oxanium"] },
  { name: "Fraunces", version: "Fontsource 5.3", licence: "OFL-1.1", url: "https://github.com/undercasetype/Fraunces", use: "Type in Hearth & Timber. Copyright 2020 The Fraunces Project Authors", packages: ["@fontsource/fraunces"] },
  { name: "Chakra Petch", version: "Fontsource 5.3", licence: "OFL-1.1", url: "https://github.com/m4rc1e/Chakra-Petch", use: "Type in Tactical. Copyright 2018 The Chakra Petch Project Authors", packages: ["@fontsource/chakra-petch"] },
  { name: "Space Grotesk", version: "Fontsource 5.3", licence: "OFL-1.1", url: "https://github.com/floriankarsten/space-grotesk", use: "Type in Midnight Cyber. Copyright 2020 The Space Grotesk Project Authors", packages: ["@fontsource/space-grotesk"] },
  { name: "Playfair Display", version: "Fontsource 5.3", licence: "OFL-1.1", url: "https://github.com/clauseggers/Playfair-Display", use: "Type in Grandmaster. Copyright 2017 The Playfair Display Project Authors, with Reserved Font Name “Playfair Display”", packages: ["@fontsource/playfair-display"] },
];

const ENGINE = {
  source: "https://github.com/official-stockfish/Stockfish/tree/sf_19",
  build: "9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f",
};

export function Licences() {
  return (
    <article className="prose">
      <h1>Licences</h1>
      <p className="lead">
        The open-source work inside Dusk.Chess, and who made it. The <a href="licences.txt">full licence texts</a> are one file.
      </p>

      <section>
        <h2>Chess pieces</h2>
        <p>
          There are six sets. Pixel ’96 and Cyber Vector were drawn for Dusk.Chess, and the other four are unchanged from
          their sources. Every folder has the full licence, and the hash of each file.
        </p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Set</th>
                <th scope="col">Drawn by</th>
                <th scope="col">Licence</th>
                <th scope="col">Files</th>
              </tr>
            </thead>
            <tbody>
              {PIECES.map((set) => (
                <tr key={set.id}>
                  <th scope="row">
                    {set.name} <span className="muted">({PIECE_SETS.find(({ id }) => id === set.id)?.label})</span>
                  </th>
                  <td>{set.url ? <a href={set.url}>{set.author}</a> : set.author}</td>
                  <td>
                    <a href={`pieces/${set.id}/LICENSE`}>{set.licence}</a>
                  </td>
                  <td>
                    <a href={`pieces/${set.id}/SOURCE.md`}>Sources</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">Wikimedia Commons offers Cburnett’s pieces under several licences. Dusk.Chess uses the 3-clause BSD licence.</p>
        <details>
          <summary>3-clause BSD licence for the Cburnett pieces</summary>
          <pre className="licence">{BSD_3}</pre>
        </details>
      </section>

      <section>
        <h2>In the app you are using</h2>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Part</th>
                <th scope="col">Version</th>
                <th scope="col">Licence</th>
                <th scope="col">What it does</th>
              </tr>
            </thead>
            <tbody>
              {LICENSED.map((part) => (
                <tr key={part.name}>
                  <th scope="row">
                    <a href={part.url}>{part.name}</a>
                  </th>
                  <td className="num">{part.version}</td>
                  <td>{part.licence}</td>
                  <td className="wide">{part.use}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>On the server only</h2>
        <p>
          $DUSK games are checked after they end by <a href={ENGINE.source}>Stockfish 19</a>, which is licensed under GPLv3. It
          runs as its own unmodified program, separate from this app. No part of it is in the page you are reading.
        </p>
        <dl className="facts">
          <div>
            <dt>Official Linux build, SHA-256</dt>
            <dd>
              <Long value={ENGINE.build} />
            </dd>
          </div>
        </dl>
      </section>
    </article>
  );
}
