#!/usr/bin/env python3
"""Build a <65 KB WOFF2 sign-font subset for the Yutai 3D street project.

Reads config/yutai_sign_corpus.json, aggregates every unique Han character /
digit / letter used on shop signs, then subsets an SIL OFL open-source CJK
font (Noto Sans SC / 思源黑体, falling back to LXGW WenKai / 霞鹜文楷 or a
local system CJK font) with fonttools and writes:

  public/assets/fonts/yutai-sign.woff2
  public/assets/fonts/manifest.json

Design constraints:
  * Only writes inside public/assets/fonts/ (plus optional --update-charset
    on config/yutai_sign_corpus.json).
  * Never fatal: if fonttools / brotli are missing, or the network is blocked
    / slow, the script degrades cleanly, writes a manifest with
    status="degraded", and exits 0 so the frontend can fall back to
    PingFang SC / STHeiti / Songti SC / Microsoft YaHei.

Usage:
  python scripts/build-font-subset.py            # auto re-exec into .venv
  python scripts/build-font-subset.py --offline  # no network, local fonts only
  python scripts/build-font-subset.py --update-charset
  python scripts/build-font-subset.py --check    # validate existing subset
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORPUS_PATH = ROOT / "config" / "yutai_sign_corpus.json"
OUT_DIR = ROOT / "public" / "assets" / "fonts"
OUT_FONT = OUT_DIR / "yutai-sign.woff2"
OUT_MANIFEST = OUT_DIR / "manifest.json"
VENV_PYTHON = ROOT / ".venv" / "bin" / "python"

FONT_FAMILY = "YutaiSign"
MAX_BYTES = 65_000  # strictly "< 65 KB"
DOWNLOAD_TIMEOUT = 25  # seconds per URL
FALLBACK_STACK = [
    "YutaiSign",
    "PingFang SC",
    "Hiragino Sans GB",
    "STHeiti",
    "Songti SC",
    "Microsoft YaHei",
    "sans-serif",
]

# Open-source SIL OFL fonts. GitHub raw first, jsDelivr CDN as mirror.
REMOTE_SOURCES = [
    {
        "id": "noto-sans-sc-bold",
        "family": "Noto Sans SC Bold (思源黑体)",
        "license": "SIL OFL 1.1",
        "filename": "NotoSansSC-Bold.otf",
        "urls": [
            "https://raw.githubusercontent.com/googlefonts/noto-cjk/main/Sans/SubsetOTF/SC/NotoSansSC-Bold.otf",
            "https://cdn.jsdelivr.net/gh/googlefonts/noto-cjk@main/Sans/SubsetOTF/SC/NotoSansSC-Bold.otf",
            "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/SubsetOTF/SC/NotoSansSC-Bold.otf",
        ],
    },
    {
        "id": "lxgw-wenkai-medium",
        "family": "LXGW WenKai Medium (霞鹜文楷)",
        "license": "SIL OFL 1.1",
        "filename": "LXGWWenKai-Medium.ttf",
        "urls": [
            "https://raw.githubusercontent.com/lxgw/LxgwWenKai/main/fonts/TTF/LXGWWenKai-Medium.ttf",
            "https://cdn.jsdelivr.net/gh/lxgw/LxgwWenKai@main/fonts/TTF/LXGWWenKai-Medium.ttf",
            "https://github.com/lxgw/LxgwWenKai/releases/download/v1.530/LXGWWenKai-Medium.ttf",
        ],
    },
]

LOCAL_SOURCES = [
    {
        "id": "local-hiragino-sans-gb",
        "family": "Hiragino Sans GB (local)",
        "license": "Apple system font (local only)",
        "paths": ["/System/Library/Fonts/Hiragino Sans GB.ttc"],
        "collection": True,
    },
    {
        "id": "local-songti",
        "family": "Songti SC (local)",
        "license": "Apple system font (local only)",
        "paths": ["/System/Library/Fonts/Supplemental/Songti.ttc"],
        "collection": True,
    },
    {
        "id": "local-noto-cjk",
        "family": "Noto Sans CJK (local)",
        "license": "SIL OFL 1.1",
        "paths": [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
            "/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc",
        ],
        "collection": True,
    },
    {
        "id": "local-windows-yahei",
        "family": "Microsoft YaHei Bold (local)",
        "license": "Microsoft system font (local only)",
        "paths": ["C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/msyhbd.ttf"],
        "collection": True,
    },
    {
        "id": "local-arial-unicode",
        "family": "Arial Unicode MS (local)",
        "license": "Apple system font (local only)",
        "paths": ["/Library/Fonts/Arial Unicode.ttf"],
        "collection": False,
    },
]

# Display-text keys inside the corpus that actually get painted on signboards.
DISPLAY_KEYS = {"name", "subtitle", "phone", "tag", "label"}
DISPLAY_LISTS = {"fallbackLocalNames", "halfClosedOverlay", "roads", "vacant"}


def _reexec_in_venv() -> None:
    """If fonttools/brotli are not importable, transparently re-exec inside .venv."""
    if os.environ.get("YUTAI_FONT_NO_REEXEC") == "1":
        return
    try:
        import fontTools  # noqa: F401
        import brotli  # noqa: F401
        return
    except Exception:
        pass
    if VENV_PYTHON.exists():
        # Note: .venv/bin/python is usually a symlink to the system interpreter,
        # so compare sys.prefix (the venv root) rather than resolved executables.
        try:
            if Path(sys.prefix).resolve() == (ROOT / ".venv").resolve():
                return
        except OSError:
            pass
        os.environ["YUTAI_FONT_NO_REEXEC"] = "1"
        os.execv(str(VENV_PYTHON), [str(VENV_PYTHON), str(Path(__file__).resolve()), *sys.argv[1:]])


def load_corpus() -> dict:
    with CORPUS_PATH.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def collect_display_strings(node, key: str | None = None, out: list[str] | None = None) -> list[str]:
    """Recursively collect only human-visible sign strings from the corpus."""
    if out is None:
        out = []
    if isinstance(node, str):
        if key in DISPLAY_KEYS or key in DISPLAY_LISTS:
            out.append(node)
    elif isinstance(node, list):
        if key in DISPLAY_LISTS or key == "vacant":
            for item in node:
                collect_display_strings(item, key, out)
        else:
            for item in node:
                collect_display_strings(item, key, out)
    elif isinstance(node, dict):
        # Skip metadata / brand palette color blobs.
        if key == "meta":
            for k in ("region", "roads"):
                if k in node:
                    collect_display_strings(node[k], k, out)
            return out
        if key == "brandPalettes":
            for v in node.values():
                if isinstance(v, dict) and "label" in v:
                    out.append(str(v["label"]))
            return out
        for k, v in node.items():
            if k in DISPLAY_KEYS or k in DISPLAY_LISTS:
                collect_display_strings(v, k, out)
            elif k in {"signs", "statusSigns", "categories", "landmarks"}:
                collect_display_strings(v, k, out)
    return out


def aggregate_charset(corpus: dict) -> list[str]:
    """Return sorted unique charset: Han chars, digits 0-9, ASCII letters, punctuation."""
    strings = collect_display_strings(corpus)
    chars: set[str] = set()
    for s in strings:
        for ch in s:
            if ch.isspace():
                continue
            chars.add(ch)
    # Always include all digits (phone numbers / rents) and the punctuation
    # that appears on signboards. Latin letters are only included when they
    # actually occur in the corpus (e.g. PPR, G), which keeps the subset
    # comfortably below the 65 KB budget.
    for ch in "0123456789":
        chars.add(ch)
    for ch in "-·()（）/":
        chars.add(ch)

    def sort_key(ch: str):
        cp = ord(ch)
        if 0x4E00 <= cp <= 0x9FFF:
            return (0, cp)
        if ch.isdigit():
            return (1, cp)
        if ch.isalpha():
            return (2, cp)
        return (3, cp)

    return sorted(chars, key=sort_key)


def write_charset_to_corpus(corpus: dict, charset: list[str]) -> None:
    corpus["charset"] = charset
    with CORPUS_PATH.open("w", encoding="utf-8") as fh:
        json.dump(corpus, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def cache_dir() -> Path:
    d = Path(tempfile.gettempdir()) / "yutai-font-cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def download_font(source: dict) -> Path | None:
    """Try each mirror URL; returns cached path or None on any failure."""
    dest = cache_dir() / source["filename"]
    if dest.exists() and dest.stat().st_size > 100_000:
        return dest
    for url in source["urls"]:
        try:
            print(f"[font] downloading {source['id']} <- {url}", flush=True)
            req = urllib.request.Request(url, headers={"User-Agent": "yutai-sign-font-builder/1.0"})
            with urllib.request.urlopen(req, timeout=DOWNLOAD_TIMEOUT) as resp:
                data = resp.read()
            if len(data) < 100_000:
                print(f"[font] unexpected small download ({len(data)} bytes), skipping", flush=True)
                continue
            tmp = dest.with_suffix(dest.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(dest)
            return dest
        except Exception as exc:  # network blocked / timeout / HTTP error
            print(f"[font] download failed ({type(exc).__name__}: {exc})", flush=True)
            continue
    return None


def _pick_face_index(font_path: Path, is_collection: bool, codepoints: set[int]) -> int:
    """Pick the .ttc face with the best coverage (and boldest weight when tied)."""
    if not is_collection or font_path.suffix.lower() not in {".ttc", ".otc"}:
        return 0
    from fontTools.ttLib import TTCollection

    best = (0, -1.0)
    try:
        coll = TTCollection(str(font_path), lazy=True)
        for idx, face in enumerate(coll.fonts):
            cmap = face.getBestCmap() or {}
            covered = sum(1 for cp in codepoints if cp in cmap)
            weight = 0
            try:
                weight = int(face["OS/2"].usWeightClass)
            except Exception:
                pass
            score = covered * 1000 + weight
            if score > best[1]:
                best = (idx, score)
        coll.close()
    except Exception:
        return 0
    return best[0]


def build_subset(font_path: Path, source: dict, is_collection: bool, charset: list[str]) -> tuple[bytes, dict]:
    from fontTools import subset
    from fontTools.ttLib import TTFont

    codepoints = {ord(ch) for ch in charset}
    face_index = _pick_face_index(font_path, is_collection, codepoints)

    def _run(layout_features: list[str], desubroutinize: bool) -> tuple[bytes, int, int]:
        options = subset.Options()
        options.layout_features = layout_features
        options.hinting = False
        options.desubroutinize = desubroutinize
        options.notdef_outline = True
        options.recalc_bounds = True
        options.recalc_timestamp = False
        options.canonical_order = True
        options.drop_tables += ["DSIG", "EBDT", "EBLC", "EBSC", "Zapf", "hdmx", "VDMX", "gasp", "meta"]
        options.name_IDs = [1, 2, 3, 4, 5, 6]
        options.name_languages = [0x409]
        options.glyph_names = False

        font = TTFont(str(font_path), fontNumber=face_index, lazy=False)
        subsetter = subset.Subsetter(options=options)
        subsetter.populate(unicodes=codepoints)
        subsetter.subset(font)
        font.flavor = "woff2"
        buf = _BytesSink()
        font.save(buf)
        glyphs = len(font.getGlyphOrder())
        font.close()
        return buf.getvalue(), glyphs, face_index

    # First attempt: full layout features. If too large, retry minimal.
    data, glyph_count, face_index = _run(["*"], True)
    if len(data) > MAX_BYTES:
        data, glyph_count, face_index = _run(["kern", "liga"], True)
    if len(data) > MAX_BYTES:
        data, glyph_count, face_index = _run([], True)
    return data, {"glyphCount": glyph_count, "faceIndex": face_index}


class _BytesSink:
    def __init__(self) -> None:
        self._chunks: list[bytes] = []

    def write(self, b) -> int:
        self._chunks.append(bytes(b))
        return len(b)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        pass

    def tell(self) -> int:
        return sum(len(c) for c in self._chunks)

    def seekable(self) -> bool:
        return False

    def getvalue(self) -> bytes:
        return b"".join(self._chunks)


def write_manifest(payload: dict) -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with OUT_MANIFEST.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def make_manifest(status: str, message: str, charset: list[str], **extra) -> dict:
    manifest = {
        "schema": "yutai-sign-font-manifest/v1",
        "family": FONT_FAMILY,
        "file": OUT_FONT.name,
        "url": f"/assets/fonts/{OUT_FONT.name}",
        "format": "woff2",
        "status": status,
        "under65KB": False,
        "maxBytes": MAX_BYTES,
        "charsetSize": len(charset),
        "generatedAt": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "fallbackStack": FALLBACK_STACK,
        "message": message,
    }
    manifest.update(extra)
    return manifest


def try_fonttools() -> bool:
    try:
        import fontTools  # noqa: F401
        import brotli  # noqa: F401
        return True
    except Exception as exc:
        print(f"[font] fonttools/brotli unavailable: {exc}", flush=True)
        return False


def build(offline: bool, update_charset: bool) -> int:
    corpus = load_corpus()
    charset = aggregate_charset(corpus)
    han = sum(1 for c in charset if 0x4E00 <= ord(c) <= 0x9FFF)
    digits = sum(1 for c in charset if c.isdigit())
    letters = sum(1 for c in charset if c.isalpha() and ord(c) < 128)
    print(
        f"[font] corpus charset: {len(charset)} unique chars "
        f"({han} Han + {digits} digits + {letters} letters + symbols)",
        flush=True,
    )
    if update_charset:
        write_charset_to_corpus(corpus, charset)
        print("[font] updated config/yutai_sign_corpus.json charset", flush=True)

    OUT_DIR.mkdir(parents=True, exist_ok=True)

    if not try_fonttools():
        manifest = make_manifest(
            "degraded",
            "fonttools/brotli not available; frontend falls back to system CJK fonts.",
            charset,
        )
        write_manifest(manifest)
        print("[font] DEGRADED -> system font fallback manifest written", flush=True)
        return 0

    # Try remote open-source fonts (unless --offline), then local system fonts.
    candidates: list[tuple[Path, dict, bool, str]] = []
    if not offline:
        for source in REMOTE_SOURCES:
            path = download_font(source)
            if path is not None:
                candidates.append((path, source, False, "download"))
    for source in LOCAL_SOURCES:
        for p in source["paths"]:
            path = Path(p)
            if path.exists():
                candidates.append((path, source, bool(source.get("collection")), "local"))
                break

    if not candidates:
        manifest = make_manifest(
            "degraded",
            "No source font could be downloaded or found locally; using system font fallback.",
            charset,
        )
        write_manifest(manifest)
        print("[font] DEGRADED -> no source font available", flush=True)
        return 0

    last_error = ""
    for font_path, source, is_collection, origin in candidates:
        try:
            print(f"[font] subsetting {source['id']} ({origin}: {font_path.name})", flush=True)
            data, info = build_subset(font_path, source, is_collection, charset)
            if len(data) > MAX_BYTES:
                last_error = f"{source['id']} subset is {len(data)} bytes (> {MAX_BYTES})"
                print(f"[font] {last_error}; trying next source", flush=True)
                continue
            tmp = OUT_FONT.with_suffix(".woff2.part")
            tmp.write_bytes(data)
            tmp.replace(OUT_FONT)
            manifest = make_manifest(
                "ok",
                "Subset built with fonttools; safe to serve from public/assets/fonts/.",
                charset,
                bytes=len(data),
                under65KB=True,
                source={
                    "id": source["id"],
                    "family": source["family"],
                    "license": source["license"],
                    "origin": origin,
                },
                **info,
            )
            write_manifest(manifest)
            print(
                f"[font] OK: {OUT_FONT.relative_to(ROOT)} = {len(data)} bytes "
                f"({len(data) / 1024:.1f} KB, {info['glyphCount']} glyphs, "
                f"{len(charset)} chars) source={source['id']}",
                flush=True,
            )
            return 0
        except Exception as exc:
            last_error = f"{source['id']}: {type(exc).__name__}: {exc}"
            print(f"[font] failed: {last_error}", flush=True)

    manifest = make_manifest(
        "degraded",
        f"Subsetting failed ({last_error or 'unknown error'}); using system font fallback.",
        charset,
    )
    write_manifest(manifest)
    print(f"[font] DEGRADED -> {manifest['message']}", flush=True)
    return 0


def check() -> int:
    corpus = load_corpus()
    charset = aggregate_charset(corpus)
    problems: list[str] = []

    if not OUT_FONT.exists():
        problems.append(f"missing {OUT_FONT.relative_to(ROOT)}")
    elif OUT_FONT.stat().st_size >= MAX_BYTES:
        problems.append(f"{OUT_FONT.name} is {OUT_FONT.stat().st_size} bytes (>= {MAX_BYTES})")
    else:
        try:
            from fontTools.ttLib import TTFont

            font = TTFont(str(OUT_FONT), lazy=True)
            cmap = font.getBestCmap() or {}
            missing = [ch for ch in charset if ord(ch) not in cmap]
            if missing:
                problems.append(f"{len(missing)} chars missing from subset: {''.join(missing[:24])}")
            font.close()
        except Exception as exc:
            problems.append(f"cannot read subset: {exc}")

    if not OUT_MANIFEST.exists():
        problems.append("missing manifest.json")
    else:
        try:
            manifest = json.loads(OUT_MANIFEST.read_text(encoding="utf-8"))
            if manifest.get("status") != "ok":
                problems.append(f"manifest status={manifest.get('status')!r}: {manifest.get('message')}")
            if manifest.get("bytes", 0) >= MAX_BYTES:
                problems.append("manifest bytes >= 65 KB")
        except Exception as exc:
            problems.append(f"invalid manifest.json: {exc}")

    if problems:
        print("[font] CHECK FAILED:")
        for p in problems:
            print(f"  - {p}")
        return 1
    print(
        f"[font] CHECK OK: {OUT_FONT.relative_to(ROOT)} = {OUT_FONT.stat().st_size} bytes, "
        f"{len(charset)} corpus chars covered"
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Yutai sign font subset (<65 KB WOFF2).")
    parser.add_argument("--offline", action="store_true", help="never touch the network; use local fonts only")
    parser.add_argument("--update-charset", action="store_true", help="write aggregated charset back to corpus JSON")
    parser.add_argument("--check", action="store_true", help="verify the built subset and manifest, then exit")
    args = parser.parse_args()

    _reexec_in_venv()

    if args.check:
        return check()
    return build(offline=args.offline, update_charset=args.update_charset)


if __name__ == "__main__":
    raise SystemExit(main())
