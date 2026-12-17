"""Create the keyless Chrome Web Store upload from the unpacked extension."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

PROJECT = Path(__file__).resolve().parents[2]
SOURCE = PROJECT / "extension"
OUTPUT = Path(__file__).with_name("AirBridge-Chrome-Web-Store-v1.1.0.zip")

with ZipFile(OUTPUT, "w", ZIP_DEFLATED) as archive:
    manifest = json.loads((SOURCE / "manifest.json").read_text())
    manifest.pop("key", None)  # Web Store rejects this field on new uploads.
    archive.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
    for path in sorted(SOURCE.rglob("*")):
        if path.is_file() and path.name not in {"manifest.json", "install-host-macos.command"}:
            archive.write(path, path.relative_to(SOURCE))

print(OUTPUT)
