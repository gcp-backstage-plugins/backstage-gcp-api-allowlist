# Diagram sources

`functional*.svg` (how an API change reaches a project) and `architecture*.svg` (what the repository is made of),
light and dark, are the two diagrams of the README. They are Excalidraw exports, generated from code. Solid outline =
in this repository, dashed = outside it. Draw only what the code on `master` does.

- `gen.py`: the layout as code. Edit this file, never the generated ones. Fixed seeds: a second run gives the same
  scenes.
- `*.excalidraw`: the scenes it writes; they open on excalidraw.com.
- `render.py`: exports each scene to a self-contained `.svg` (Excalifont embedded, no external URL) and to a `.png`
  preview, through headless Chrome.

| Diagram | Follows |
|---|---|
| `functional` | `plugins/gcp-api-allowlist/src/components/`, `plugins/gcp-api-allowlist-backend/src/` (`router/`, `projects/`, `changes/`) |
| `architecture` | `plugins/*/package.json`, `plugins/gcp-api-allowlist-backend/src/plugin.ts` and `database/migrations.ts`, `schemas/`, `templates/`, `scripts/`, `.github/workflows/ci.yml` |

## Regenerate

`render.py` needs a folder that is not committed (`EXCALIDRAW_TOOLS`), built once outside the repository with Node.js
and npm:

```sh
tools=$HOME/.cache/excalidraw-tools && mkdir -p "$tools" && cd "$tools"
npm init -y >/dev/null
npm install --no-fund --no-audit --save-exact \
  @excalidraw/excalidraw@0.18.0 react@18.3.1 react-dom@18.3.1 esbuild@0.25.12
printf '%s\n' 'export { exportToSvg } from "@excalidraw/excalidraw";' >entry.js
npx esbuild entry.js --bundle --minify --format=iife --global-name=ExcalidrawLib \
  --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --define:import.meta.url='"http://localhost/"' --loader:.css=empty \
  --outfile=excalidraw.bundle.js
mkdir -p fonts && cp -R node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont fonts/
```

Then, from the root of the repository (`CHROME` = path of Chrome or Chromium; the default is the macOS location):

```sh
names="functional functional-dark architecture architecture-dark"
python3 docs/diagrams/gen.py docs/diagrams
EXCALIDRAW_TOOLS=$HOME/.cache/excalidraw-tools python3 docs/diagrams/render.py docs/diagrams $names
for name in $names; do python3 .harness/scripts/diagrams-render.py --stamp "$name"; done
python3 .harness/scripts/diagrams-render.py --check   # the CI step
```

Look at the four `docs/diagrams/*.png` previews, then delete them: they are not committed. The stamp ties each export
to its scene: CI fails when a scene changes without a new export. Update a diagram in the same pull request as the
change it describes.
