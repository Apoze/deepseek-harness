"""Anchor a Word comment around the unique paragraph containing a visible clause."""

import argparse
from pathlib import Path
import tempfile
from zipfile import ZipFile

from lxml import etree
from .opc import rezip, safe_extract
from .word_parts import NS, add_comment


def annotate(source, output, clause, text, author, parent=None):
    if source.resolve() == output.resolve() or not clause.strip() or not text.strip():
        raise ValueError("Provide a separate output, a clause and a comment")
    with tempfile.TemporaryDirectory() as staging:
        root = Path(staging)
        with ZipFile(source) as archive:
            if len(archive.namelist()) != len(set(archive.namelist())):
                raise ValueError("Duplicate document parts")
            safe_extract(archive, root)
        xml = root / "word/document.xml"
        tree = etree.parse(str(xml), etree.XMLParser(resolve_entities=False, no_network=True))
        matches = []
        for paragraph in tree.xpath("//w:body//w:p", namespaces=NS):
            visible = "".join(paragraph.xpath(".//w:t[not(ancestor::w:del or ancestor::w:moveFrom)]/text()", namespaces=NS))
            if clause in visible:
                matches.append(paragraph)
        if len(matches) != 1:
            raise ValueError(f"Clause matched {len(matches)} paragraphs; supply a unique phrase from the current text")
        cid, _, _ = add_comment(root, text, author=author, initials="".join(w[0] for w in author.split())[:8], parent_id=parent)
        w = "{" + NS["w"] + "}"
        attrs = {w + "id": str(cid)}
        paragraph = matches[0]
        paragraph.insert(int(paragraph.find(w + "pPr") is not None), etree.Element(w + "commentRangeStart", attrs))
        etree.SubElement(paragraph, w + "commentRangeEnd", attrs)
        etree.SubElement(etree.SubElement(paragraph, w + "r"), w + "commentReference", attrs)
        tree.write(str(xml), encoding="UTF-8", xml_declaration=True)
        rezip(root, output)
        print(f"Saved comment {cid} to {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--clause", required=True)
    parser.add_argument("--text", required=True)
    parser.add_argument("--author", default="DSH")
    parser.add_argument("--parent", type=int, help="Reply to a threaded comment ID")
    args = parser.parse_args()
    annotate(args.source, args.output, args.clause, args.text, args.author, args.parent)
