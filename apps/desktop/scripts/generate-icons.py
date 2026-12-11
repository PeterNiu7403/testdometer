#!/usr/bin/env python3
"""
Deterministic geometric tachometer icon generator for Testdometer (Tauri v2 macOS).

Produces:
  - src-tauri/icons/icon.svg
  - src-tauri/icons/tray-template.svg
  - src-tauri/icons/32x32.png
  - src-tauri/icons/128x128.png
  - src-tauri/icons/128x128@2x.png
  - src-tauri/icons/icon.png (512x512)
  - src-tauri/icons/icon.icns (via macOS iconutil when available)
  - src-tauri/icons/tray-template.png (44x44 monochrome black+alpha Retina template)

Uses only Python standard library + optional macOS `iconutil`.
"""

from __future__ import annotations

import math
import os
import shutil
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONS_DIR = ROOT / "src-tauri" / "icons"

APP_ICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none">
  <defs>
    <linearGradient id="bg" x1="64" y1="48" x2="448" y2="464" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#141A23"/>
      <stop offset="100%" stop-color="#090C11"/>
    </linearGradient>
    <linearGradient id="arc" x1="112" y1="350" x2="400" y2="144" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#10B981"/>
      <stop offset="65%" stop-color="#38BDF8"/>
      <stop offset="100%" stop-color="#F59E0B"/>
    </linearGradient>
  </defs>
  <rect x="24" y="24" width="464" height="464" rx="112" fill="url(#bg)" stroke="#232D3B" stroke-width="10"/>
  <path d="M 134 358 A 158 158 0 1 1 378 358" stroke="#1E293B" stroke-width="32" stroke-linecap="round"/>
  <path d="M 134 358 A 158 158 0 1 1 384 190" stroke="url(#arc)" stroke-width="32" stroke-linecap="round"/>
  <line x1="256" y1="268" x2="352" y2="188" stroke="#F8FAFC" stroke-width="20" stroke-linecap="round"/>
  <circle cx="256" cy="268" r="26" fill="#0F172A" stroke="#38BDF8" stroke-width="12"/>
  <rect x="192" y="360" width="128" height="22" rx="11" fill="#10B981"/>
</svg>
"""

TRAY_TEMPLATE_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 44" fill="none">
  <path d="M 9.5 32.5 A 15.5 15.5 0 1 1 34.5 32.5" stroke="#000000" stroke-width="4.2" stroke-linecap="round"/>
  <line x1="22" y1="24" x2="31.5" y2="15.5" stroke="#000000" stroke-width="3.6" stroke-linecap="round"/>
  <circle cx="22" cy="24" r="3.4" fill="#000000"/>
</svg>
"""


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def smoothstep(edge0: float, edge1: float, x: float) -> float:
    if edge0 == edge1:
        return 0.0
    t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def sdf_rounded_rect(px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float) -> float:
    qx = abs(px - cx) - (hx - r)
    qy = abs(py - cy) - (hy - r)
    dx = max(qx, 0.0)
    dy = max(qy, 0.0)
    return math.hypot(dx, dy) + min(max(qx, qy), 0.0) - r


def sdf_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    pax, pay = px - ax, py - ay
    bax, bay = bx - ax, by - ay
    denom = bax * bax + bay * bay
    h = clamp((pax * bax + pay * bay) / denom, 0.0, 1.0) if denom > 0.0 else 0.0
    return math.hypot(pax - bax * h, pay - bay * h)


def sdf_arc(px: float, py: float, cx: float, cy: float, radius: float, start_deg: float, end_deg: float) -> float:
    """Distance to circular arc sweeping clockwise from start_deg to end_deg (screen coords: 0=right, 90=down)."""
    dx = px - cx
    dy = py - cy
    ang = math.degrees(math.atan2(dy, dx))
    # Normalize angle relative to start_deg in [0, 360)
    rel = (ang - start_deg) % 360.0
    span = (end_deg - start_deg) % 360.0
    if span == 0.0:
        span = 360.0
    if rel <= span:
        return abs(math.hypot(dx, dy) - radius)
    # Closest endpoint
    a0 = math.radians(start_deg)
    a1 = math.radians(end_deg)
    d0 = math.hypot(px - (cx + radius * math.cos(a0)), py - (cy + radius * math.sin(a0)))
    d1 = math.hypot(px - (cx + radius * math.cos(a1)), py - (cy + radius * math.sin(a1)))
    return min(d0, d1)


def blend_over(dst: tuple[float, float, float, float], src: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    out_r = (sr * sa + dr * da * (1.0 - sa)) / out_a
    out_g = (sg * sa + dg * da * (1.0 - sa)) / out_a
    out_b = (sb * sa + db * da * (1.0 - sa)) / out_a
    return (out_r, out_g, out_b, out_a)


def lerp_color(c0: tuple[float, float, float], c1: tuple[float, float, float], t: float) -> tuple[float, float, float]:
    t = clamp(t, 0.0, 1.0)
    return (
        c0[0] + (c1[0] - c0[0]) * t,
        c0[1] + (c1[1] - c0[1]) * t,
        c0[2] + (c1[2] - c0[2]) * t,
    )


def write_png(path: Path, width: int, height: int, rgba_bytes: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)  # Filter type 0 (None)
        start = y * stride
        raw_rows.extend(rgba_bytes[start : start + stride])

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=9)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    path.write_bytes(png)


def render_app_icon(size: int) -> bytes:
    """Render geometric tachometer app icon at size x size with smooth SDF antialiasing."""
    buf = bytearray(size * size * 4)
    aa = 1.5 / size  # in normalized [0, 1] coordinates
    # Normalized geometry (0..1)
    cx, cy = 0.5, 0.525
    arc_r = 0.31
    arc_half_w = 0.033
    # Sweep from 138 deg (bottom-left) clockwise through top (270 deg) to 42 deg (bottom-right) -> 264 deg span
    track_start, track_end = 138.0, 42.0
    # Active progress sweep from 138 deg to 342 deg (204 deg span ~77%)
    active_end = 342.0
    needle_tip_x = cx + 0.215 * math.cos(math.radians(325.0))
    needle_tip_y = cy + 0.215 * math.sin(math.radians(325.0))

    c_bg_top = (22.0, 29.0, 39.0)
    c_bg_bot = (9.0, 12.0, 17.0)
    c_border = (42.0, 56.0, 74.0)
    c_track = (30.0, 41.0, 59.0)
    c_emerald = (16.0, 185.0, 129.0)
    c_cyan = (56.0, 189.0, 248.0)
    c_amber = (245.0, 158.0, 11.0)
    c_white = (248.0, 250.0, 252.0)
    c_hub_fill = (15.0, 23.0, 42.0)

    idx = 0
    for y in range(size):
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size
            pixel = (0.0, 0.0, 0.0, 0.0)

            # Rounded macOS squircle-like container
            d_box = sdf_rounded_rect(nx, ny, 0.5, 0.5, 0.455, 0.455, 0.215)
            bg_alpha = 1.0 - smoothstep(-aa, aa, d_box)
            if bg_alpha > 0.0:
                grad_t = clamp((nx * 0.4 + ny * 0.6), 0.0, 1.0)
                br, bg, bb = lerp_color(c_bg_top, c_bg_bot, grad_t)
                # Subtle radial glow behind dial center
                center_dist = math.hypot(nx - cx, ny - cy)
                glow = max(0.0, 1.0 - center_dist / 0.44) ** 2 * 0.16
                br = min(255.0, br + 56.0 * glow)
                bg = min(255.0, bg + 189.0 * glow)
                bb = min(255.0, bb + 248.0 * glow)
                pixel = blend_over(pixel, (br, bg, bb, bg_alpha))

                # Crisp 1px-equivalent outer bezel stroke
                d_ring = abs(d_box + 0.008) - 0.009
                ring_a = (1.0 - smoothstep(-aa, aa, d_ring)) * bg_alpha
                if ring_a > 0.0:
                    pixel = blend_over(pixel, (c_border[0], c_border[1], c_border[2], ring_a))

                # Background gauge track
                d_track = sdf_arc(nx, ny, cx, cy, arc_r, track_start, track_end) - arc_half_w
                track_a = (1.0 - smoothstep(-aa, aa, d_track)) * bg_alpha
                if track_a > 0.0:
                    pixel = blend_over(pixel, (c_track[0], c_track[1], c_track[2], track_a))

                # Active telemetry sweep arc (emerald -> cyan -> amber tip)
                d_active = sdf_arc(nx, ny, cx, cy, arc_r, track_start, active_end) - arc_half_w
                active_a = (1.0 - smoothstep(-aa, aa, d_active)) * bg_alpha
                if active_a > 0.0:
                    ang = math.degrees(math.atan2(ny - cy, nx - cx))
                    rel_deg = (ang - track_start) % 360.0
                    # Handle rounded endcaps cleanly without 360-degree wraparound
                    if rel_deg > 280.0:
                        rel = 0.0
                    else:
                        rel = clamp(rel_deg / 204.0, 0.0, 1.0)
                    if rel < 0.72:
                        ar, ag, ab = lerp_color(c_emerald, c_cyan, rel / 0.72)
                    else:
                        ar, ag, ab = lerp_color(c_cyan, c_amber, (rel - 0.72) / 0.28)
                    pixel = blend_over(pixel, (ar, ag, ab, active_a))

                # Subtle inner precision tick marks (5 radial ticks)
                for tick_deg in (150.0, 210.0, 270.0, 330.0, 30.0):
                    rad = math.radians(tick_deg)
                    ax = cx + 0.225 * math.cos(rad)
                    ay = cy + 0.225 * math.sin(rad)
                    bx = cx + 0.252 * math.cos(rad)
                    by = cy + 0.252 * math.sin(rad)
                    d_tick = sdf_segment(nx, ny, ax, ay, bx, by) - 0.008
                    tick_a = (1.0 - smoothstep(-aa, aa, d_tick)) * 0.45 * bg_alpha
                    if tick_a > 0.0:
                        pixel = blend_over(pixel, (148.0, 163.0, 184.0, tick_a))

                # Needle
                d_needle = sdf_segment(nx, ny, cx, cy, needle_tip_x, needle_tip_y) - 0.020
                needle_a = (1.0 - smoothstep(-aa, aa, d_needle)) * bg_alpha
                if needle_a > 0.0:
                    pixel = blend_over(pixel, (c_white[0], c_white[1], c_white[2], needle_a))

                # Center hub ring + core
                d_hub = math.hypot(nx - cx, ny - cy) - 0.056
                hub_a = (1.0 - smoothstep(-aa, aa, d_hub)) * bg_alpha
                if hub_a > 0.0:
                    pixel = blend_over(pixel, (c_cyan[0], c_cyan[1], c_cyan[2], hub_a))
                d_core = math.hypot(nx - cx, ny - cy) - 0.032
                core_a = (1.0 - smoothstep(-aa, aa, d_core)) * bg_alpha
                if core_a > 0.0:
                    pixel = blend_over(pixel, (c_hub_fill[0], c_hub_fill[1], c_hub_fill[2], core_a))

                # Bottom status pill
                d_pill = sdf_rounded_rect(nx, ny, 0.5, 0.745, 0.125, 0.022, 0.022)
                pill_a = (1.0 - smoothstep(-aa, aa, d_pill)) * bg_alpha
                if pill_a > 0.0:
                    pixel = blend_over(pixel, (c_emerald[0], c_emerald[1], c_emerald[2], pill_a))

            buf[idx] = int(clamp(round(pixel[0]), 0, 255))
            buf[idx + 1] = int(clamp(round(pixel[1]), 0, 255))
            buf[idx + 2] = int(clamp(round(pixel[2]), 0, 255))
            buf[idx + 3] = int(clamp(round(pixel[3] * 255.0), 0, 255))
            idx += 4

    return bytes(buf)


def render_tray_template(size: int) -> bytes:
    """Render crisp monochrome black+alpha template icon for macOS menu bar."""
    buf = bytearray(size * size * 4)
    aa = 0.9 / size
    cx, cy = 0.5, 0.54
    arc_r = 0.35
    arc_half_w = 0.052
    needle_tip_x = cx + 0.255 * math.cos(math.radians(320.0))
    needle_tip_y = cy + 0.255 * math.sin(math.radians(320.0))

    idx = 0
    for y in range(size):
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size
            d_arc = sdf_arc(nx, ny, cx, cy, arc_r, 136.0, 44.0) - arc_half_w
            d_needle = sdf_segment(nx, ny, cx, cy, needle_tip_x, needle_tip_y) - 0.044
            d_hub = math.hypot(nx - cx, ny - cy) - 0.082
            d = min(d_arc, d_needle, d_hub)
            alpha = 1.0 - smoothstep(-aa, aa, d)
            buf[idx] = 0
            buf[idx + 1] = 0
            buf[idx + 2] = 0
            buf[idx + 3] = int(clamp(round(alpha * 255.0), 0, 255))
            idx += 4

    return bytes(buf)


def build_icns(out_icns: Path) -> None:
    if shutil.which("iconutil") is None:
        print("iconutil not found; skipping .icns generation")
        return

    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "icon.iconset"
        iconset.mkdir()
        specs = [
            ("icon_16x16.png", 16),
            ("icon_16x16@2x.png", 32),
            ("icon_32x32.png", 32),
            ("icon_32x32@2x.png", 64),
            ("icon_128x128.png", 128),
            ("icon_128x128@2x.png", 256),
            ("icon_256x256.png", 256),
            ("icon_256x256@2x.png", 512),
            ("icon_512x512.png", 512),
            ("icon_512x512@2x.png", 1024),
        ]
        cache: dict[int, bytes] = {}
        for filename, px in specs:
            if px not in cache:
                cache[px] = render_app_icon(px)
            write_png(iconset / filename, px, px, cache[px])

        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(out_icns)],
            check=True,
        )


def main() -> None:
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    (ICONS_DIR / "icon.svg").write_text(APP_ICON_SVG, encoding="utf-8")
    (ICONS_DIR / "tray-template.svg").write_text(TRAY_TEMPLATE_SVG, encoding="utf-8")

    for name, px in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 512),
    ]:
        write_png(ICONS_DIR / name, px, px, render_app_icon(px))

    write_png(ICONS_DIR / "tray-template.png", 44, 44, render_tray_template(44))
    build_icns(ICONS_DIR / "icon.icns")
    print(f"Generated Testdometer icons in {ICONS_DIR}")


if __name__ == "__main__":
    main()
