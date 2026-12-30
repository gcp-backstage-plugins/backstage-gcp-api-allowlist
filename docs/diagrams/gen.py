#!/usr/bin/env python3
"""Build the two README diagrams as .excalidraw files (light + dark).

Usage: python3 gen.py OUTDIR
Writes functional (how an API change reaches a project) and architecture (what
the repository is made of), each as NAME.excalidraw and NAME-dark.excalidraw.
Layout as code: fixed coordinates, fixed seeds, so a second run gives the same
files. Solid outline = code of this repository, dashed = outside it.
"""

import json
import random
import sys

LIGHT = {"bg": "#ffffff", "ink": "#1e1e1e", "muted": "#6b737c", "stop": "#c92a2a"}
DARK = {"bg": "#0d1117", "ink": "#d0d7de", "muted": "#8b949e", "stop": "#ff8787"}
# light fill -> dark fill (same hue, low luminance)
FILLS = {
    "blue": ("#a5d8ff", "#1b3a57"),
    "green": ("#b2f2bb", "#1d4428"),
    "teal": ("#c3fae8", "#143f37"),
    "red": ("#ffc9c9", "#562525"),
    "violet": ("#d0bfff", "#35275c"),
    "yellow": ("#ffec99", "#4a3f12"),
    "gray": ("#e9ecef", "#262c33"),
    "none": ("transparent", "transparent"),
}
EXCALIFONT = 5
CHAR_W = 0.5  # average glyph width / font size, enough to size free text


class Scene:
    def __init__(self, dark):
        self.dark = dark
        self.pal = DARK if dark else LIGHT
        self.els = []
        self.n = 0
        self.rnd = random.Random(42)

    def _base(self, kind, x, y, w, h, **kw):
        self.n += 1
        el = {
            "id": f"{kind[:2]}{self.n}",
            "type": kind,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": self.pal["ink"],
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": None,
            "roundness": None,
            "seed": self.rnd.randint(1, 2**31 - 1),
            "version": 1,
            "versionNonce": self.rnd.randint(1, 2**31 - 1),
            "isDeleted": False,
            "boundElements": [],
            "updated": 1,
            "link": None,
            "locked": False,
        }
        el.update(kw)
        self.els.append(el)
        return el

    def text(self, x, y, s, size=20, align="left", w=None, color=None, container=None, valign="top"):
        lines = s.split("\n")
        h = len(lines) * size * 1.25
        if w is None:
            w = max(len(line) for line in lines) * size * CHAR_W
        return self._base(
            "text",
            x,
            y,
            w,
            h,
            text=s,
            originalText=s,
            fontSize=size,
            fontFamily=EXCALIFONT,
            textAlign=align,
            verticalAlign=valign,
            containerId=container,
            lineHeight=1.25,
            autoResize=True,
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
        )

    def note(self, x, y, s, size=18, color="muted"):
        return self.text(x, y, s, size=size, color=color)

    def box(self, x, y, w, h, label="", fill="gray", size=20, dashed=False, ellipse=False, stroke=None, width=2):
        el = self._base(
            "ellipse" if ellipse else "rectangle",
            x,
            y,
            w,
            h,
            backgroundColor=FILLS[fill][1 if self.dark else 0],
            strokeStyle="dashed" if dashed else "solid",
            strokeWidth=width,
            strokeColor=self.pal.get(stroke, stroke) or self.pal["ink"],
            roundness=None if ellipse else {"type": 3},
        )
        if label:
            th = (label.count("\n") + 1) * size * 1.25
            t = self.text(
                x + 6, y + (h - th) / 2, label, size=size, align="center", w=w - 12, container=el["id"], valign="middle"
            )
            el["boundElements"].append({"type": "text", "id": t["id"]})
        return el

    def frame(self, x, y, w, h, title, size=22, stroke="muted", width=2):
        el = self.box(x, y, w, h, fill="none", stroke=stroke, width=width)
        self.text(x + 14, y + 10, title, size=size, color=stroke)
        return el

    def arrow(self, pts, both=False, dashed=False, start=None, end=None, color=None):
        x0, y0 = pts[0]
        rel = [[px - x0, py - y0] for px, py in pts]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        el = self._base(
            "arrow",
            x0,
            y0,
            max(xs) - min(xs),
            max(ys) - min(ys),
            points=rel,
            lastCommittedPoint=None,
            startArrowhead="arrow" if both else None,
            endArrowhead="arrow",
            elbowed=False,
            strokeStyle="dashed" if dashed else "solid",
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
            roundness={"type": 2} if len(pts) == 2 else None,
            startBinding=None,
            endBinding=None,
        )
        for key, tgt in (("startBinding", start), ("endBinding", end)):
            if tgt is not None:
                el[key] = {"elementId": tgt["id"], "focus": 0, "gap": 4}
                tgt["boundElements"].append({"type": "arrow", "id": el["id"]})
        return el

    def doc(self):
        return {
            "type": "excalidraw",
            "version": 2,
            "source": "docs/diagrams/gen.py",
            "elements": self.els,
            "appState": {"viewBackgroundColor": self.pal["bg"], "gridSize": None},
            "files": {},
        }


def functional(dark):
    """The path of one API change, from the developer to the project."""
    s = Scene(dark)
    s.text(40, 20, "GCP API allowlist: how an API change reaches a project", size=28)
    s.note(40, 64, "solid: this plugin (pre-alpha) · dashed: outside it")

    x, w, rx, rw = 40, 440, 600, 330  # main path on the left, what it reads or where it stops on the right
    mid = x + w / 2

    dev = s.box(x, 110, w, 76, "Developer\nsigned in to Backstage", fill="blue", ellipse=True, dashed=True)
    pick = s.box(x, 236, w, 76, "Pick a project\nonly those gcp-core lets you read", fill="green")
    board = s.box(x, 362, w, 100, "Switchboard\neach API: catalog tier, live state, drift", fill="green")
    review = s.box(x, 542, w, 76, "Review the batch\nthen Apply via GitOps", fill="green")
    checks = s.box(x, 668, w, 100, "Checks on the server\npermission, project access,\ncatalog rules, no duplicate", fill="yellow")
    patch = s.box(x, 818, w, 76, "Patch the API list\nof the project's IaC file", fill="green")
    mr = s.box(x, 974, w, 76, "Merge or pull request\nin your IaC repository", fill="violet", dashed=True)
    merge = s.box(x, 1100, w, 76, "You review and merge,\nyour pipeline applies it", fill="violet", dashed=True)
    hist = s.box(x, 1226, w, 100, "Change history\nMERGED, then APPLIED once\nthe project really shows it", fill="green")

    cat = s.box(rx, 236, rw, 76, "Catalog in Git\nallowed, restricted,\nforbidden, locked", fill="violet", dashed=True, size=18)
    live = s.box(rx, 374, rw, 76, "Google Cloud project\nenabled APIs, read only", fill="teal", dashed=True)
    exc = s.box(rx, 530, rw, 100, "Exception request\nan administrator approves\nit, or rejects it", fill="gray")
    stop = s.box(rx, 680, rw, 76, "Refused\nnothing is sent", fill="red", stroke="stop")
    shadow = s.box(rx, 818, rw, 76, "Shadow mode (default)\ndiff in the audit log only", fill="gray")

    for a, b, y0, y1 in (
        (dev, pick, 186, 236),
        (pick, board, 312, 362),
        (board, review, 462, 542),
        (review, checks, 618, 668),
        (checks, patch, 768, 818),
        (patch, mr, 894, 974),
        (mr, merge, 1050, 1100),
        (merge, hist, 1176, 1226),
    ):
        s.arrow([(mid, y0), (mid, y1)], start=a, end=b)
    s.text(mid + 14, 490, "allowed", size=18)
    s.text(mid + 14, 922, "shadow mode off", size=18)

    s.arrow([(rx, 274), (540, 274), (540, 388), (x + w, 388)], start=cat, end=board)
    s.arrow([(rx, 424), (x + w, 424)], start=live, end=board)
    s.arrow([(x + w - 60, 462), (x + w - 60, 500), (765, 500), (765, 530)], start=board, end=exc)
    s.text(560, 472, "restricted", size=18)
    s.arrow([(x + w, 718), (rx, 718)], start=checks, end=stop, color="stop")
    s.text(x + w + 34, 688, "fail", size=18, color="stop")
    s.arrow([(x + w, 856), (rx, 856)], start=patch, end=shadow)
    s.arrow([(x + w, 1138), (765, 1138), (765, 1200)], start=merge)
    gcp = s.box(rx, 1200, rw, 76, "Google Cloud project\nAPI enabled or disabled", fill="teal", dashed=True)
    s.arrow([(rx, 1246), (x + w, 1246)], start=gcp, end=hist)
    return s.doc()


def architecture(dark):
    """What the repository holds and what it talks to."""
    s = Scene(dark)
    s.text(40, 20, "GCP API allowlist: what it is made of", size=28)
    s.note(40, 64, "solid: in this repository (pre-alpha) · dashed: outside it")

    kit = s.box(40, 110, 520, 80, "templates/ + HOW_TO_INTEGRATE.md\nadopter kit: config, wiring, IAM, CI", fill="yellow")
    app = s.box(660, 110, 300, 80, "Your Backstage app\nfrontend and backend", fill="blue", dashed=True)
    s.arrow([(560, 150), (660, 150)], start=kit, end=app)

    pk = s.frame(40, 240, 520, 530, "plugins/")
    fe = s.box(60, 290, 480, 104, "gcp-api-allowlist (frontend)\nproject selector, switchboard,\nreview, history, administration", fill="green")
    be = s.box(60, 460, 480, 104, "gcp-api-allowlist-backend\nREST routes, catalog sync, live\nstate, change requests, health", fill="green")
    s.arrow([(300, 394), (300, 460)], start=fe, end=be)
    s.text(314, 414, "REST API", size=18)
    node = s.box(60, 630, 215, 120, "-node\nIaC patchers:\ntfvars, YAML,\nJSON lists", fill="green", size=18)
    com = s.box(325, 630, 215, 120, "-common\ncontracts, pure\nengines; used by\nthe other three", fill="green", size=18)
    s.arrow([(167, 564), (167, 630)], start=be, end=node)
    s.arrow([(432, 564), (432, 630)], start=be, end=com)
    s.arrow([(810, 190), (810, 342), (560, 342)], start=app, end=pk)
    s.text(660, 308, "installs", size=18)

    core = s.box(660, 446, 300, 132, "gcp-core packages\n(sibling repository)\nproject access, Google\nclients, GitOps, ITSM, UI", fill="violet", dashed=True)
    s.arrow([(560, 512), (660, 512)], start=pk, end=core)
    s.text(588, 482, "uses", size=18)

    git = s.box(660, 640, 300, 104, "GitLab or GitHub\ncatalog and IaC files,\nmerge or pull requests", fill="gray", dashed=True)
    su = s.box(660, 784, 300, 76, "Service Usage API\nenabled APIs, read only", fill="teal", dashed=True)
    itsm = s.box(660, 900, 300, 76, "ITSM tool (optional)\na ticket per change", fill="gray", dashed=True)
    s.arrow([(760, 578), (760, 640)], start=core, end=git)
    s.arrow([(960, 512), (1000, 512), (1000, 822), (960, 822)], start=core, end=su)
    s.arrow([(960, 490), (1024, 490), (1024, 938), (960, 938)], start=core, end=itsm)

    db = s.box(40, 830, 290, 104, "PostgreSQL\ncatalog, requests,\naudit log, job runs", fill="teal", dashed=True)
    sch = s.box(360, 830, 200, 104, "schemas/\ncatalog format,\ngenerated", fill="yellow")
    s.arrow([(300, 564), (300, 830)], start=be, end=db)
    s.arrow([(432, 750), (432, 830)], start=com, end=sch)

    s.box(40, 984, 520, 104, ".github/workflows/ + scripts/\ndocs, genericity, types, lint, tests,\nbuild, generated files", fill="yellow")
    return s.doc()


def main():
    out = sys.argv[1]
    for name, fn in (("functional", functional), ("architecture", architecture)):
        for dark, suffix in ((False, ""), (True, "-dark")):
            with open(f"{out}/{name}{suffix}.excalidraw", "w") as f:
                json.dump(fn(dark), f, indent=1)
                f.write("\n")


if __name__ == "__main__":
    main()
