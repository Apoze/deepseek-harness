"""Package a local macOS Desktop Apoze from a single-architecture Desktop build."""

import argparse
import hashlib
from pathlib import Path
import plistlib
import struct
import subprocess
from tempfile import TemporaryDirectory
import uuid


BUNDLE_ID = "com.maz.deepseek-harness.desktop-apoze"
DISPLAY_NAME = "DeepSeek Harness Desktop Apoze"


def personalize_launcher(executable):
    # Apple TN3178: local-network privacy may identify the responsible app by LC_UUID.
    # Hash the code section, which survives signing, so repackaging is reproducible.
    data = executable.read_bytes()
    magic, cpu, subtype, filetype, count, size = struct.unpack_from("<6I", data)
    if magic != 0xfeedfacf or filetype != 2 or 32 + size > len(data):
        raise ValueError("Expected a single-architecture 64-bit macOS executable")
    cursor = 32
    uuid_fields = []
    code_sections = []
    for _ in range(count):
        kind, length = struct.unpack_from("<II", data, cursor)
        if length < 8 or cursor + length > 32 + size:
            raise ValueError("Invalid Mach-O load command")
        if kind == 0x1b and length == 24:  # LC_UUID
            uuid_fields.append(cursor + 8)
        if kind == 0x19:  # LC_SEGMENT_64
            sections, = struct.unpack_from("<I", data, cursor + 64)
            if length != 72 + 80 * sections:
                raise ValueError("Invalid Mach-O section table")
            for index in range(sections):
                offset = cursor + 72 + 80 * index
                name, segment, _, nbytes, start = struct.unpack_from("<16s16sQQI", data, offset)
                if (segment.rstrip(b"\0"), name.rstrip(b"\0")) == (b"__TEXT", b"__text"):
                    if not nbytes or start + nbytes > len(data):
                        raise ValueError("Invalid executable section")
                    code_sections.append(hashlib.sha256(data[start:start + nbytes]).hexdigest())
        cursor += length
    if cursor != 32 + size or len(uuid_fields) != 1 or len(code_sections) != 1:
        raise ValueError("Expected one executable code section and one build UUID")
    build = uuid.uuid5(uuid.NAMESPACE_DNS, f"{BUNDLE_ID}/{cpu}/{subtype}/{code_sections[0]}")
    with executable.open("r+b") as stream:
        stream.seek(uuid_fields[0])
        stream.write(build.bytes)
    return build


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Packaged Desktop .app")
    parser.add_argument("output", type=Path, help="New, unoccupied path ending in .app")
    parser.add_argument("--home", type=Path, required=True, help="Existing Desktop DSH_HOME")
    parser.add_argument("--sign", required=True, help="Local code-signing identity or certificate fingerprint")
    args = parser.parse_args()
    if args.output.suffix != ".app" or args.output.exists() or not args.home.is_dir():
        parser.error("Provide an unused .app output and an existing Desktop home")
    with TemporaryDirectory(dir=args.output.parent) as directory:
        app = Path(directory) / args.output.name
        subprocess.run(["/usr/bin/ditto", args.source, app], check=True)
        plist = app / "Contents/Info.plist"
        metadata = plistlib.loads(plist.read_bytes())
        if metadata["CFBundleIdentifier"] not in ("com.deepseek.harness", BUNDLE_ID):
            raise ValueError("Expected a packaged DeepSeek Harness Desktop")
        metadata["CFBundleIdentifier"] = BUNDLE_ID
        metadata["CFBundleDisplayName"] = DISPLAY_NAME
        metadata["NSLocalNetworkUsageDescription"] = "Desktop Apoze accède à vos services locaux, dont SearXNG pour les recherches web."
        metadata.setdefault("LSEnvironment", {})["DSH_HOME"] = str(args.home.resolve())
        plist.write_bytes(plistlib.dumps(metadata))
        build = personalize_launcher(app / "Contents/MacOS" / metadata["CFBundleExecutable"])
        subprocess.run(["/usr/bin/codesign", "--force", "--sign", args.sign, "--identifier", BUNDLE_ID,
                        "--preserve-metadata=entitlements,flags,runtime", "--timestamp=none", app], check=True)
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], check=True)
        app.rename(args.output)
        print(f"{DISPLAY_NAME}: {build}")


if __name__ == "__main__":
    main()
