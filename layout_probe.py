#!/usr/bin/env python3
"""Geometry and raster probe for a compiled LaTeX PDF.

The probe is deliberately read-only.  It reports page overflow, suspicious text
overlaps, large layout whitespace, and whether labelled floats are too far from
their first hyperlinked reference.  Node decides whether a controlled repair is
safe and performs the actual source edit and rebuild.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
from collections import Counter

import fitz


def rounded_mode(values, digits=1):
    if not values:
        return None
    counts = Counter(round(value, digits) for value in values)
    return counts.most_common(1)[0][0]


def read_group(text, index):
    while index < len(text) and text[index].isspace():
        index += 1
    if index >= len(text) or text[index] != "{":
        raise ValueError(f"expected '{{' near {text[index:index + 24]!r}")
    depth = 0
    start = index + 1
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start:index], index + 1
        index += 1
    raise ValueError("unclosed brace group")


def parse_newlabels(aux_path):
    if not os.path.exists(aux_path):
        return {}
    text = open(aux_path, encoding="utf-8", errors="replace").read()
    labels = {}
    cursor = 0
    token = "\\newlabel{"
    while True:
        found = text.find(token, cursor)
        if found < 0:
            break
        key_start = found + len(token)
        key_end = text.find("}", key_start)
        if key_end < 0:
            break
        key = text[key_start:key_end]
        try:
            outer, cursor = read_group(text, key_end + 1)
            values = []
            at = 0
            for _ in range(5):
                value, at = read_group(outer, at)
                values.append(value)
            labels[key] = {
                "number": values[0],
                "page": int(values[1]),
                "title": values[2],
                "anchor": values[3],
            }
        except (ValueError, IndexError):
            cursor = key_end + 1
    return labels


def rect_json(rect):
    return [round(float(rect[0]), 2), round(float(rect[1]), 2),
            round(float(rect[2]), 2), round(float(rect[3]), 2)]


def intersection_area(a, b):
    width = min(a[2], b[2]) - max(a[0], b[0])
    height = min(a[3], b[3]) - max(a[1], b[1])
    return width * height if width > 0 and height > 0 else 0.0


def area(rect):
    return max(0.0, rect[2] - rect[0]) * max(0.0, rect[3] - rect[1])


def is_math_font(font):
    return bool(re.match(
        r"^(CM|MSAM|MSBM|EUFM|EUSM|RSFS|Symbol|MT|DejaVu|LMMath|LatinModernMath)",
        font or "",
    ))


def get_lines(page):
    result = []
    data = page.get_text("dict")
    for block_index, block in enumerate(data.get("blocks", [])):
        if block.get("type") != 0:
            continue
        for line_index, line in enumerate(block.get("lines", [])):
            spans = line.get("spans", [])
            text = "".join(span.get("text", "") for span in spans).strip()
            if not text:
                continue
            result.append({
                "bbox": tuple(float(v) for v in line["bbox"]),
                "text": text,
                "fonts": [span.get("font", "") for span in spans],
                "sizes": [float(span.get("size", 0)) for span in spans],
                "block": block_index,
                "block_width": float(block["bbox"][2] - block["bbox"][0]),
                "line": line_index,
            })
    return result


def line_is_math(line):
    return any(is_math_font(font) for font in line["fonts"])


def line_is_body_prose(line):
    if len(line["text"]) < 20:
        return False
    if line_is_math(line):
        return False
    width = line["bbox"][2] - line["bbox"][0]
    return max(line["sizes"] or [0]) >= 8.4 and width >= 115


def find_graphics(page):
    rects = []
    for drawing in page.get_drawings():
        rect = drawing.get("rect")
        if rect is None:
            continue
        box = (float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1))
        if box[2] - box[0] > 0.1 and box[3] - box[1] > 0.1:
            rects.append(box)
    for image in page.get_images(full=True):
        for rect in page.get_image_rects(image[0]):
            box = (float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1))
            if box[2] - box[0] > 0.1 and box[3] - box[1] > 0.1:
                rects.append(box)
    parent = list(range(len(rects)))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left, right):
        left, right = find(left), find(right)
        if left != right:
            parent[right] = left

    gap = 4.0
    for i, a in enumerate(rects):
        for j in range(i):
            b = rects[j]
            if (a[0] <= b[2] + gap and b[0] <= a[2] + gap
                    and a[1] <= b[3] + gap and b[1] <= a[3] + gap):
                union(i, j)
    groups = {}
    for i, rect in enumerate(rects):
        groups.setdefault(find(i), []).append(rect)
    clusters = []
    for group in groups.values():
        x0 = min(rect[0] for rect in group)
        y0 = min(rect[1] for rect in group)
        x1 = max(rect[2] for rect in group)
        y1 = max(rect[3] for rect in group)
        if x1 - x0 > 15 and y1 - y0 > 10:
            clusters.append((x0, y0, x1, y1))
    return clusters


def gray_runs(data, width, height, x0, x1, y0, y1, threshold=245):
    """Return row booleans with ink for one x-strip, and its y coordinates."""
    left = max(0, min(width, int(math.floor(x0))))
    right = max(left, min(width, int(math.ceil(x1))))
    top = max(0, min(height, int(math.floor(y0))))
    bottom = max(top, min(height, int(math.ceil(y1))))
    rows = []
    for y in range(top, bottom):
        offset = y * width
        rows.append(any(value < threshold for value in data[offset + left:offset + right]))
    return rows, top, bottom


def analyze_pdf(pdf_path, aux_path, max_float_pages, min_bottom_pt, min_internal_pt):
    doc = fitz.open(pdf_path)
    width = float(doc[0].rect.width)
    height = float(doc[0].rect.height)
    pages_lines = [get_lines(page) for page in doc]

    left_edges = []
    right_edges = []
    left_outer = []
    right_outer = []
    for lines in pages_lines:
        for line in lines:
            x0, _, x1, _ = line["bbox"]
            if x1 <= width * 0.5 + 2 and x1 > width * 0.3:
                left_edges.append(x1)
            if x0 >= width * 0.5 - 2 and x0 < width * 0.7:
                right_edges.append(x0)
            if x0 < width * 0.2:
                left_outer.append(x0)
            if x1 > width * 0.8:
                right_outer.append(x1)
    left_col_right = rounded_mode(left_edges)
    right_col_left = rounded_mode(right_edges)
    left_col_left = rounded_mode([value for value in left_outer if value > width * 0.03])
    right_col_right = rounded_mode([value for value in right_outer if value < width * 0.97])
    if left_col_left is None:
        left_col_left = min((line["bbox"][0] for lines in pages_lines for line in lines), default=36.0)
    if right_col_right is None:
        right_col_right = max((line["bbox"][2] for lines in pages_lines for line in lines), default=width - 36.0)
    two_column = (left_col_right is not None and right_col_left is not None
                  and right_col_left > left_col_right + 0.004 * width
                  and right_col_left - left_col_right < 0.12 * width)
    if not two_column:
        left_col_right = right_col_right
        right_col_left = left_col_left
    gutter_tol = 7.0
    page_edge_tol = 12.0
    issues = []
    whitespace_events = []
    page_metrics = []

    def add(severity, code, page_number, message, **extra):
        issue = {"severity": severity, "code": code, "page": page_number, "message": message}
        issue.update(extra)
        issues.append(issue)

    for page_index, page in enumerate(doc):
        page_number = page_index + 1
        lines = pages_lines[page_index]
        graphics = find_graphics(page)
        # Render before line checks.  Rows with ink in the central gutter form
        # full-width float/title bands; text inside those bands belongs to a
        # deliberately spanning element, not to a column overflow.
        pix = page.get_pixmap(dpi=72, colorspace=fitz.csGRAY, alpha=False, annots=False)
        data = pix.samples
        pixel_scale_x = pix.width / width
        pixel_scale_y = pix.height / height
        gutter_bands = []
        if two_column:
            gx0 = int(round((left_col_right + 1.0) * pixel_scale_x))
            gx1 = int(round((right_col_left - 1.0) * pixel_scale_x))
            gutter_rows = []
            for py in range(int(44 * pixel_scale_y), min(pix.height, int((height - 24) * pixel_scale_y))):
                offset = py * pix.width
                gutter_rows.append((py, any(value < 245 for value in data[offset + gx0:offset + gx1])))
            runs = []
            start = None
            for py, has_ink in gutter_rows:
                if has_ink and start is None:
                    start = py
                if not has_ink and start is not None:
                    runs.append([start, py])
                    start = None
            if start is not None:
                runs.append([start, gutter_rows[-1][0] + 1])
            for run in runs:
                if gutter_bands and run[0] - gutter_bands[-1][1] <= 55 * pixel_scale_y:
                    gutter_bands[-1][1] = run[1]
                else:
                    gutter_bands.append(run)
            gutter_bands = [(a / pixel_scale_y, b / pixel_scale_y) for a, b in gutter_bands]

        for line in lines:
            x0, y0, x1, y1 = line["bbox"]
            text = line["text"].replace("\n", " ")[:90]
            if x0 < page_edge_tol or x1 > width - page_edge_tol or y0 < page_edge_tol or y1 > height - page_edge_tol:
                add("error", "page-overflow", page_number,
                    f"Text outside safe page bounds: {text!r}", bbox=rect_json((x0, y0, x1, y1)))
                continue
            center_y = (y0 + y1) / 2.0
            in_gutter_band = any(a <= center_y <= b for a, b in gutter_bands)
            centered_span = abs((x0 + x1) / 2.0 - width / 2.0) <= 25.0 and (x1 - x0) > 0.3 * width
            full_width = ((x1 - x0) > 0.5 * width or line["block_width"] > 0.5 * width
                          or in_gutter_band or centered_span)
            if two_column and not full_width:
                if x0 < width * 0.5 - 5:
                    if x1 > left_col_right + gutter_tol:
                        add("error", "column-overflow", page_number,
                            f"Left-column text crosses the gutter: x={x1:.1f} > {left_col_right + gutter_tol:.1f}: {text!r}",
                            bbox=rect_json((x0, y0, x1, y1)))
                    elif x0 < left_col_left - gutter_tol:
                        add("error", "column-overflow", page_number,
                            f"Left-column text crosses the outer margin: x0={x0:.1f} < {left_col_left - gutter_tol:.1f}: {text!r}",
                            bbox=rect_json((x0, y0, x1, y1)))
                elif x0 > width * 0.5 - 5:
                    if x0 < right_col_left - gutter_tol:
                        add("error", "column-overflow", page_number,
                            f"Right-column text crosses the gutter: x0={x0:.1f} < {right_col_left - gutter_tol:.1f}: {text!r}",
                            bbox=rect_json((x0, y0, x1, y1)))
                    elif x1 > right_col_right + gutter_tol:
                        add("error", "column-overflow", page_number,
                            f"Right-column text crosses the outer margin: x={x1:.1f} > {right_col_right + gutter_tol:.1f}: {text!r}",
                            bbox=rect_json((x0, y0, x1, y1)))
            elif full_width:
                if x0 < left_col_left - gutter_tol or x1 > right_col_right + gutter_tol:
                    add("error", "column-overflow", page_number,
                        f"Full-width text crosses the text frame: {text!r}",
                        bbox=rect_json((x0, y0, x1, y1)))
            else:
                if x0 < left_col_left - gutter_tol or x1 > right_col_right + gutter_tol:
                    add("error", "column-overflow", page_number,
                        f"Single-column text crosses the text frame: {text!r}",
                        bbox=rect_json((x0, y0, x1, y1)))

        # Text-text overlap: ignore math-font fragments and compare only
        # different extraction blocks.  Shrinking avoids harmless descender
        # overlap between consecutive normal lines.
        for i in range(len(lines)):
            left = lines[i]
            if line_is_math(left):
                continue
            ax0, ay0, ax1, ay1 = left["bbox"]
            sh = 0.18 * (ay1 - ay0)
            aa = (ax0 + 1, ay0 + sh, ax1 - 1, ay1 - sh)
            for j in range(i + 1, len(lines)):
                right = lines[j]
                if left["block"] == right["block"] or line_is_math(right):
                    continue
                bx0, by0, bx1, by1 = right["bbox"]
                bh = 0.18 * (by1 - by0)
                bb = (bx0 + 1, by0 + bh, bx1 - 1, by1 - bh)
                overlap = intersection_area(aa, bb)
                if overlap <= 2:
                    continue
                ratio = overlap / max(1.0, min(area(aa), area(bb)))
                if ratio > 0.12:
                    add("error", "text-overlap", page_number,
                        f"Text lines overlap ({ratio:.0%} of smaller box): {left['text'][:42]!r} vs {right['text'][:42]!r}",
                        bbox=rect_json(left["bbox"]), bbox2=rect_json(right["bbox"]))

        # Body prose crossing a drawing/image cluster is suspicious.  Short
        # labels inside plots and captions in a smaller font are ignored.
        for line in lines:
            if not line_is_body_prose(line):
                continue
            bbox = line["bbox"]
            for cluster in graphics:
                overlap = intersection_area(bbox, cluster)
                if overlap > 8 and overlap / max(1.0, area(bbox)) > 0.08:
                    add("error", "graphics-text-overlap", page_number,
                        f"Body text overlaps a drawing/image cluster ({overlap:.0f} pt^2): {line['text'][:70]!r}",
                        bbox=rect_json(bbox), graphics_bbox=rect_json(cluster))

        # Raster whitespace.  At 72 dpi one pixel is one PDF point; derive the
        # scale from the pixmap anyway so this also works for other page sizes.
        if two_column:
            regions = [
                ("left", (left_col_left - 3) * pixel_scale_x, (left_col_right + 3) * pixel_scale_x),
                ("right", (right_col_left - 3) * pixel_scale_x, (right_col_right + 3) * pixel_scale_x),
            ]
        else:
            regions = [("full", (left_col_left - 3) * pixel_scale_x, (right_col_right + 3) * pixel_scale_x)]
        top_pt = max(44.0, 0.22 * height) if page_index == 0 else 44.0
        bottom_pt = height - 24.0
        page_ws = {"page": page_number, "columns": []}
        for name, x0p, x1p in regions:
            rows, top_p, bottom_p = gray_runs(
                data, pix.width, pix.height, x0p, x1p,
                top_pt * pixel_scale_y, bottom_pt * pixel_scale_y,
            )
            ink_rows = [i for i, has_ink in enumerate(rows) if has_ink]
            if not ink_rows:
                continue
            first_ink, last_ink = ink_rows[0], ink_rows[-1]
            trailing = (len(rows) - 1 - last_ink) / pixel_scale_y
            internal = []
            start = None
            for i in range(first_ink, last_ink + 1):
                if not rows[i] and start is None:
                    start = i
                if rows[i] and start is not None:
                    length = (i - start) / pixel_scale_y
                    if length >= min_internal_pt:
                        internal.append({
                            "y0": round((top_p + start) / pixel_scale_y, 1),
                            "y1": round((top_p + i) / pixel_scale_y, 1),
                            "height_pt": round(length, 1),
                        })
                    start = None
            if start is not None:
                length = (last_ink + 1 - start) / pixel_scale_y
                if length >= min_internal_pt:
                    internal.append({
                        "y0": round((top_p + start) / pixel_scale_y, 1),
                        "y1": round((top_p + last_ink + 1) / pixel_scale_y, 1),
                        "height_pt": round(length, 1),
                    })
            trailing_pt = round(trailing, 1)
            if page_index < len(doc) - 1 and trailing_pt > min_bottom_pt:
                excess = round(trailing_pt - min_bottom_pt, 1)
                whitespace_events.append({
                    "page": page_number, "column": name, "kind": "bottom",
                    "y0": round((bottom_p - trailing * pixel_scale_y) / pixel_scale_y, 1),
                    "y1": round(bottom_p / pixel_scale_y, 1),
                    "height_pt": trailing_pt, "excess_pt": excess,
                })
                add("warning", "bottom-whitespace", page_number,
                    f"Large bottom whitespace in {name} column: {trailing_pt:.1f} pt (limit {min_bottom_pt} pt).",
                    column=name, height_pt=trailing_pt)
            for gap in internal:
                excess = round(gap["height_pt"] - min_internal_pt, 1)
                whitespace_events.append({
                    "page": page_number, "column": name, "kind": "internal",
                    **gap, "excess_pt": excess,
                })
                add("warning", "internal-whitespace", page_number,
                    f"Large internal blank band in {name} column: {gap['height_pt']:.1f} pt high at y={gap['y0']:.0f}–{gap['y1']:.0f}.",
                    column=name, y0=gap["y0"], y1=gap["y1"], height_pt=gap["height_pt"])
            page_ws["columns"].append({
                "name": name,
                "trailing_blank_pt": trailing_pt,
                "internal_gaps": internal,
            })
        page_metrics.append(page_ws)

    labels = parse_newlabels(aux_path)
    float_distances = []
    if labels:
        for key, info in labels.items():
            if not info["anchor"].startswith(("figure.", "table.")):
                continue
            reference_page = None
            for page_index, page in enumerate(doc):
                if any(link.get("nameddest") == info["anchor"] for link in page.get_links()):
                    reference_page = page_index + 1
                    break
            if reference_page is None:
                continue
            distance = info["page"] - reference_page
            too_far = abs(distance) > max_float_pages
            item = {
                "label": key,
                "number": info["number"],
                "anchor": info["anchor"],
                "float_page": info["page"],
                "reference_page": reference_page,
                "distance_pages": distance,
                "too_far": too_far,
            }
            float_distances.append(item)
            if too_far:
                add("error", "float-reference-distance", info["page"],
                    f"Float {key} (number {info['number']}) is {distance:+d} page(s) from its first reference "
                    f"(float p.{info['page']}, reference p.{reference_page}; limit {max_float_pages}).",
                    label=key, distance=distance)

    result = {
        "ok": len(issues) == 0,
        "page_count": len(doc),
        "page_width_pt": width,
        "page_height_pt": height,
        "two_column": two_column,
        "column_geometry": {
            "left_margin": left_col_left,
            "left_column_right": left_col_right,
            "right_column_left": right_col_left,
            "right_margin": right_col_right,
            "gutter_tolerance_pt": gutter_tol,
        },
        "issues": issues,
        "whitespace_events": whitespace_events,
        "float_distances": float_distances,
        "pages": page_metrics,
    }
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pdf", required=True)
    parser.add_argument("--aux", required=True)
    parser.add_argument("--tex", required=True)
    parser.add_argument("--max-float-pages", type=float, default=2.0)
    parser.add_argument("--min-bottom-pt", type=float, default=64.0)
    parser.add_argument("--min-internal-pt", type=float, default=48.0)
    args = parser.parse_args()
    result = analyze_pdf(
        args.pdf, args.aux, args.max_float_pages,
        args.min_bottom_pt, args.min_internal_pt,
    )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
