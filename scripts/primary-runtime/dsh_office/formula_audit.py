"""Check formula locations and saved results in a recalculated XLSX, without saving it."""

import argparse
from collections import defaultdict
import json
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

from defusedxml.ElementTree import parse
from lxml import etree

from .opc import opc_target


def relationships(archive, part):
    directory = PurePosixPath(part).parent
    filename = PurePosixPath(part).name
    with archive.open(str(directory / "_rels" / (filename + ".rels"))) as stream:
        nodes = parse(stream).getroot()
    return {
        node.attrib["Id"]: (node.attrib["Type"].rsplit("/", 1)[-1], target)
        for node in nodes
        if (target := opc_target(node.attrib["Target"], part, node.get("TargetMode", "")))
    }


def scan(path):
    formulas, errors, uncached = set(), {}, set()
    with ZipFile(path) as archive:
        workbook, = (target for kind, target in relationships(archive, "").values() if kind == "officeDocument")
        parts = relationships(archive, workbook)
        with archive.open(workbook) as stream:
            sheets = parse(stream).getroot().findall("{*}sheets/{*}sheet")
        for sheet in sheets:
            rid = next(v for k, v in sheet.attrib.items() if k.endswith("}id"))
            kind, target = parts[rid]
            if kind != "worksheet":
                continue
            with archive.open(target) as stream:
                for _, row in etree.iterparse(stream, events=("end",), tag="{*}row", resolve_entities=False, no_network=True):
                    for cell in row.findall("{*}c"):
                        address = (sheet.attrib["name"], cell.attrib["r"])
                        value = cell.find("{*}v")
                        if cell.find("{*}f") is not None:
                            formulas.add(address)
                            if value is None or (value.text is None and cell.get("t") != "str"):
                                uncached.add(address)
                        if cell.get("t") == "e":
                            errors[address] = value.text if value is not None else "(empty error)"
                    row.clear()
                    while row.getprevious() is not None:
                        del row.getparent()[0]
    return formulas, errors, uncached


def audit(result, original=None):
    formulas, errors, uncached = scan(result)
    previous, prior_errors, _ = scan(original) if original else (set(), {}, set())
    findings = defaultdict(list)
    for cell in sorted(previous - formulas):
        findings["missing_formulas"].append(cell)
    for cell in sorted(uncached):
        findings["missing_cached_values"].append(cell)
    for cell, error in sorted(errors.items()):
        kind = "existing_errors" if cell in prior_errors and error == prior_errors[cell] else "errors"
        findings[kind].append((*cell, error))
    return {
        "formula_count": len(formulas),
        "checks_passed": not any(kind != "existing_errors" for kind in findings),
        "findings": {kind: {"count": len(items), "examples": items[:12]} for kind, items in findings.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("result", type=Path)
    parser.add_argument("--original", type=Path, help="Compare against an XLSX with the same intended formula locations")
    args = parser.parse_args()
    report = audit(args.result, args.original)
    print(json.dumps(report, ensure_ascii=False))
    raise SystemExit(0 if report["checks_passed"] else 1)
