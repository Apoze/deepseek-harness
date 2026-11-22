"""Inspect or fill an interactive PDF while retaining its widgets and original pages.

Adapted from Anthropic's PDF form workflow for DSH. See NOTICE and LICENSE.txt.
"""

import argparse
import json
import os
from pathlib import Path
import tempfile
from pypdf import PdfReader, PdfWriter


def inspect(reader):
    form = reader.root_object.get("/AcroForm")
    if not form or "/XFA" in form.get_object():
        raise ValueError("A standard interactive AcroForm is required")
    fields = reader.get_fields() or {}
    info = {}
    for name, field in fields.items():
        kind = field.get("/FT")
        if not kind:
            continue
        options = field.get("/Opt", field.get("/_States_", []))
        info[name] = {"type": str(kind), "value": field.get("/V"), "flags": field.get("/Ff", 0),
                      "choices": [str(v[0] if isinstance(v, list) else v) for v in options]}
    if not info:
        raise ValueError("No interactive fields found")
    return info


def fill(source, output, values):
    if source.resolve() == output.resolve() or not isinstance(values, dict) or not values:
        raise ValueError("Supply a separate output and a nonempty JSON object of field values")
    reader = PdfReader(source)
    fields = inspect(reader)
    for name, value in values.items():
        if name not in fields:
            raise ValueError(f"Unknown field: {name}")
        field = fields[name]
        if field["flags"] & 1 or field["type"] not in ("/Tx", "/Btn", "/Ch") or not isinstance(value, str):
            raise ValueError(f"Unsupported field or value: {name}")
        choices = field["choices"]
        if field["type"] == "/Btn" and (field["flags"] & (1 << 16) or value not in [*choices, "/Off"]):
            raise ValueError(f"Use a listed button state for {name}: {choices}")
        if field["type"] == "/Ch" and value not in choices and not field["flags"] & (1 << 18):
            raise ValueError(f"Use a listed choice for {name}: {choices}")
    writer = PdfWriter(clone_from=reader)
    writer.update_page_form_field_values(None, values, auto_regenerate=False)
    fd, temp = tempfile.mkstemp(dir=output.parent, suffix=".pdf")
    try:
        with os.fdopen(fd, "wb") as stream:
            writer.write(stream)
        saved = inspect(PdfReader(temp))
        if set(saved) != set(fields):
            raise ValueError("The PDF field inventory changed")
        for name, field in fields.items():
            if saved[name]["value"] != values.get(name, field["value"]):
                raise ValueError(f"Saved PDF field did not match: {name}")
        os.replace(temp, output)
    finally:
        Path(temp).unlink(missing_ok=True)
    print(f"Saved and verified {len(values)} fields in {output}")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    ls = commands.add_parser("list")
    ls.add_argument("source", type=Path)
    edit = commands.add_parser("fill")
    edit.add_argument("source", type=Path)
    edit.add_argument("output", type=Path)
    edit.add_argument("--values", type=json.loads, required=True)
    args = cli.parse_args()
    if args.command == "list":
        for name, field in inspect(PdfReader(args.source)).items():
            print(json.dumps({"name": name, **field}, ensure_ascii=False, default=str))
    else:
        fill(args.source, args.output, args.values)
