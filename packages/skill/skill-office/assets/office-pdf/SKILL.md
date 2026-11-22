---
name: office-pdf
description: Inspect, fill, and verify interactive PDF forms or split and merge PDF pages. Preserve editable fields and use the Office renderer for visual checks.
---

# PDF forms and pages

For a form, use the workspace Python from the environment section below and its bundled DSH helpers. Inspect the actual names and button choices first:

```sh
"$PYTHON" -m dsh_office.pdf_form list input.pdf
"$PYTHON" -m dsh_office.pdf_form fill input.pdf completed.pdf --values '{"full_name":"Jane Doe","consent":"/Yes"}'
```

Substitute the actual executable, filenames, field names and values. The helper writes a separate PDF, retains interactive fields and verifies their saved values. Use the checkbox or radio export state shown by the list command. Leave unspecified fields alone. If there are no editable fields, explain that and ask before adding a visual overlay. An XFA form requires a compatible editor.

Use `office_render` on the affected pages of the completed form to inspect the visible values and checkmarks. Inspect the result image directly. If a renderer omits widgets, verify the appearances separately rather than claiming they were visible. If `office_render`, `office_convert`, or `office_recalculate` is not in your tools, load `office` with `skill`; they appear next step.

For extracting text, merging or splitting ordinary non-form PDFs, use `pypdf` from the same interpreter and check the output page count and order. For Office to PDF export use `office_convert` on the Office source. Deliver the final workspace file with `present`.
