"""Replace one unambiguous phrase on a slide while keeping the existing text runs and slide package."""

import argparse
from bisect import bisect_right
from difflib import SequenceMatcher
import os
from pathlib import Path
import tempfile
from zipfile import ZipFile

from pptx import Presentation
from pptx.oxml.ns import qn


def text_groups(slide):
    for paragraph in slide.iter(qn("a:p")):
        group = []
        for child in paragraph:
            text = child.find(qn("a:t")) if child.tag == qn("a:r") else None
            if text is not None and text.text:
                group.append(text)
            elif child.tag != qn("a:r") and group:
                yield group
                group = []
        if group:
            yield group


def replace_phrase(slide, old, new):
    if not old or any(c in old + new for c in "\r\n\v\t"):
        raise ValueError("Provide a nonempty old phrase and use plain text within a single paragraph")
    matches = []
    for group in text_groups(slide):
        joined = "".join(node.text for node in group)
        start = joined.find(old)
        if start >= 0:
            matches.append((group, start))
            if joined.find(old, start + 1) >= 0 or len(matches) > 1:
                raise ValueError("Ambiguous phrase on this slide; include more surrounding text")
    if not matches:
        raise ValueError("Phrase not found within contiguous editable text runs on this slide")
    group, start = matches[0]
    ends, end = [], 0
    for node in group:
        end += len(node.text)
        ends.append(end)
    # Reverse order keeps offsets valid for edits to the left, even inside the same run.
    for tag, i, j, k, m in reversed(SequenceMatcher(None, old, new, autojunk=False).get_opcodes()):
        if tag == "equal":
            continue
        left, right, replacement = start + i, start + j, new[k:m]
        anchor = left - 1 if i == j == len(old) else left
        first = bisect_right(ends, anchor)
        last = bisect_right(ends, right - 1) if i != j else first
        if first != last and replacement and len(replacement) != right - left:
            raise ValueError("Replacement crosses run boundaries with a new length; edit the intended styled portions separately")
        for index in range(first, last + 1):
            begin = ends[index - 1] if index else 0
            a, b = max(left, begin), min(right, ends[index])
            piece = replacement if first == last else replacement[a-left:b-left]
            text = group[index].text or ""
            group[index].text = text[:a-begin] + piece + text[b-begin:]


def edit(source, output, slide_number, old, new):
    if source.resolve() == output.resolve():
        raise ValueError("Choose a separate output file")
    deck = Presentation(source)
    if not 1 <= slide_number <= len(deck.slides):
        raise ValueError("Slide number out of range")
    slide = deck.slides[slide_number - 1]
    replace_phrase(slide.element, old, new)
    part = str(slide.part.partname).lstrip("/")
    fd, temporary = tempfile.mkstemp(dir=output.parent, suffix=".pptx")
    try:
        with os.fdopen(fd, "wb") as stream, ZipFile(source) as before, ZipFile(stream, "w") as after:
            if len(before.namelist()) != len(set(before.namelist())):
                raise ValueError("Duplicate presentation parts")
            after.comment = before.comment
            for item in before.infolist():
                after.writestr(item, slide.part.blob if item.filename == part else before.read(item))
        os.replace(temporary, output)
    finally:
        Path(temporary).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--slide", type=int, required=True, help="One-based slide number")
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", required=True)
    args = parser.parse_args()
    edit(args.source, args.output, args.slide, args.old, args.new)
