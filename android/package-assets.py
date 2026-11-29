"""Copy the map, its local modules and the verified renderer to the APK staging directory."""
import base64
import hashlib
import os
from pathlib import Path
import re
import shutil
import sys
from urllib.request import urlopen


def collect(destination):
    project = Path(__file__).resolve().parent
    source = project.parent
    if (project / "assets").is_dir():
        shutil.copytree(project / "assets", destination)
    target = destination / "map"
    target.mkdir(parents=True)
    index = (source / "index.html").read_text()
    base = "https://unpkg.com/maplibre-gl@4.1.2/"
    vendor = target / "vendor"
    vendor.mkdir()
    local_vendor = os.environ.get("MAPLIBRE_ASSET_DIR")
    # SHA-384 values from the published 4.1.2 npm distribution.
    hashes = {
        "dist/maplibre-gl.js": "q3AR0wM1VzQVRuZgwc2pyYPArgjMNrAXLctZcYa7rBd1y1O1UanRgDrlJN913Gt5",
        "dist/maplibre-gl.css": "m6tadjb5ohv1Fw3GJynIWn5c1scKfW7kxSXuDrhlq1gdXPn7I7UL0sSKDfCUErOb",
        "LICENSE.txt": "3Zf/f+K0L6bn+JFiUedpEU79XsEmWDOSzj/+j17JomfRWmlkO60ByjZbpgZkeRiL",
    }
    for relative, digest in hashes.items():
        name = Path(relative).name
        if local_vendor:
            data = (Path(local_vendor) / name).read_bytes()
        else:
            with urlopen(base + relative, timeout=30) as response:
                data = response.read()
        if hashlib.sha384(data).digest() != base64.b64decode(digest):
            raise ValueError(f"MapLibre 4.1.2 integrity check failed for {name}")
        (vendor / name).write_bytes(data)
        if relative.startswith("dist/"):
            if index.count(base + relative) != 1 or "sha384-" + digest not in index:
                raise ValueError(f"Map HTML does not reference the pinned {name}")
            index = index.replace(base + relative, "vendor/" + name)
    (target / "index.html").write_text(index)
    for filename in ("bts-data.json", "bts-data-tmobile.json"):
        shutil.copyfile(source / filename, target / filename)

    pending = re.findall(r'(?:href|src)="((?:css|js)/[\w-]+\.(?:css|m?js))(?:\?[^"]*)?"', index)
    include = set()
    while pending:
        name = pending.pop()
        if name in include:
            continue
        include.add(name)
        destination_file = target / name
        destination_file.parent.mkdir(exist_ok=True)
        shutil.copyfile(source / name, destination_file)
        if name.startswith("js/"):
            code = destination_file.read_text()
            # The map uses both static and dynamic relative ES module imports.
            imports = re.findall(r"""["']\./([\w-]+\.m?js)(?:\?[^"']*)?["']""", code)
            pending.extend("js/" + dependency for dependency in imports)


if __name__ == "__main__":
    collect(Path(sys.argv[1]))
