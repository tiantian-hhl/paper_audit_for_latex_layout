# Paper QA for LaTeX

A local DeepSeek Harness (DSH) Host plugin for academic manuscript QA and guarded PDF layout repair. It adds four tools and never sends manuscript data to a model or to the network.

> Current platform support: `paper_audit`, `paper_build` and `paper_compare` are portable Node tools. `paper_layout` currently bundles PyMuPDF for Windows x64 and uses the Python runtime shipped with DSH Desktop. On other platforms set `PAPER_QA_PYTHON` to a Python with `PyMuPDF` installed, or use the other three tools only.

## Install

Requirements: DSH `^0.3.0-rc.3` and a local TeX installation with `pdflatex`, `bibtex` and `xelatex` if needed.

Install directly from GitHub:

```sh
dsh plugin --profile desktop add github:tiantian-hhl/paper_audit_for_latex_layout
```

After the project is listed in the awesome-dsh-plugin index, it can also be installed from the DSH Plugins / Discover page. Restart the app only if your DSH build does not activate newly installed plugins automatically.

## Tools

### `paper_audit`

Read-only source audit of the main `.tex` file:

- Chinese characters inside inline/display math;
- Chinese text inside figures, tables and algorithm pseudocode (English-float policy, on by default);
- unresolved `\ref`/`\eqref`, missing citation keys and duplicate labels;
- missing `\includegraphics`, `\input`/`\include` files;
- leftover color/colored-outline macros, `【】`, TODO/TBD and similar draft markers;
- unbalanced braces/environments and structural counts.

Typical request: “用 `paper_audit` 全面检查本论文，重点查公式里是否还有中文、图表算法是否全英文、引用是否缺失。”

### `paper_build`

Compiles the project in the order:

`pdflatex/xelatex → bibtex → same engine → same engine`

and summarizes exit codes, duration, pages, PDF size, LaTeX errors, undefined references/citations and Overfull boxes. It writes ordinary LaTeX build artifacts and regenerates the PDF. It refuses files outside `project_dir`.

### `paper_compare`

Compares a baseline and a revised source file without editing either:

- checks whether every baseline proof, algorithm block and display equation is still present;
- reports top-level section changes with Chinese-character-count deltas.

It is a textual preservation check, not a proof of mathematical equivalence or correctness.

### `paper_layout`

Inspects the **compiled PDF** and optionally performs a guarded layout repair.

`mode: "check"` (default) reports:

- text outside the safe page frame, text crossing the column gutter or outer text boundary;
- LaTeX `Overfull \hbox`/`\vbox` (the primary warning for a formula or line that is too wide);
- ordinary text-line collisions and body prose overlapping a vector-drawing or raster-image cluster, while ignoring math-font fragments, plot labels and small captions;
- large bottom whitespace in a column on non-final pages and abnormally tall internal white bands;
- page distance between every labelled figure/table and its first PDF hyperlink reference (default tolerance: 2 pages).

`mode: "repair"`:

1. Backs up the main `.tex` under `.paper-qa/backups/<timestamp>/`.
2. Tries only conservative, reversible candidates: more permissive float placement for a too-distant float; removing a `\FloatBarrier` that strands a column; adding `\emergencystretch` for slightly overfull text.
3. Rebuilds every candidate with the PDF → BibTeX → PDF → PDF chain and measures again.
4. Keeps a candidate only if the critical-issue count does not increase, no new critical issue kind appears, float distance does not worsen, whitespace penalty decreases, and page-count constraints are respected.
5. Restores and rebuilds the original source if no candidate improves the measured layout.

Text/drawing collisions and structurally wide formulas are **not** fixed by shrinking fonts, changing margins globally, deleting content or rewriting equations. The report points to the page/line and recommends a manual source-level fix (for example `split`/`multline` for an overfull display). Layout analysis is heuristic and does not replace page-by-page proofing.

## Usage examples

```text
用 paper_audit 检查本论文的公式、英文图表和引用。
用 paper_build 按 PDF-BibTeX-PDF-PDF 编译并确认日志。
用 paper_compare 比较旧稿与本稿，确认证明/算法/公式保留。
用 paper_layout 检查编译后 PDF 的溢出、重叠、异常留白和图表距离。
用 paper_layout(mode="repair") 自动处理可安全修复的版面问题。
```

`paper_layout` and `paper_build` regenerate build artifacts; the other tools are read-only. Nothing is written back to the source except the guarded `paper_layout(mode="repair")` edit and its backup.

## Scope and limitations

- Source audit is a static heuristic for common LaTeX usage, not a full TeX parser. Compiler diagnostics remain authoritative.
- Layout metrics use PDF text geometry, internal link destinations, vector drawing rectangles and a 72 dpi grayscale raster. They detect visible layout anomalies but are not a publication-grade preflight or PDF/A validator.
- Float-distance measurement relies on `hyperref` internal links. Floats without a `\label` or without a hyperlinked first reference are not distance-scored.
- Automatic repair deliberately does not handle every possible layout problem. Remaining report items should be inspected on the cited page before editing.
- The plugin never selects favorable metrics, changes experimental results or hides negative evidence.

## Tests

The Node unit tests cover source audit and revision preservation:

```sh
node test/test.mjs
```

## License and third-party code

This repository is licensed under **AGPL-3.0-only**; see [LICENSE](LICENSE).

`vendor/` includes unmodified runtime files from PyMuPDF 1.26.5 for Windows x64, which is dual-licensed under AGPL-3.0 or a commercial Artifex license. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the license notice retained in `vendor/pymupdf-1.26.5.dist-info/`.
