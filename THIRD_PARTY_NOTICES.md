# Third-party notices

## PyMuPDF 1.26.5

`vendor/` contains unmodified runtime files from the PyMuPDF 1.26.5 Windows x64 wheel, used only by `layout_probe.py` for local PDF geometry and raster inspection.

- Project: <https://github.com/pymupdf/PyMuPDF>
- Distribution: <https://pypi.org/project/PyMuPDF/1.26.5/>
- Copyright: Artifex Software, Inc. and contributors
- License: GNU Affero General Public License v3.0 or a commercial Artifex license

The full AGPL-3.0 text is provided at the repository root in [LICENSE](LICENSE). The original wheel's `COPYING`, `METADATA`, `RECORD` and `WHEEL` files are retained under `vendor/pymupdf-1.26.5.dist-info/`. Development-only headers and static libraries and generated `__pycache__` directories were removed from the vendored copy; runtime Python modules and native libraries are unchanged.

No other third-party code is bundled. The DSH Host API used by `index.js` is resolved at runtime from the installed DeepSeek Harness application and is not redistributed here.
