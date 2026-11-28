#!/usr/bin/env python3
"""Generate a distinct bright-red Xcursor theme for the computer-use agent."""
import os
import struct

IMAGE_TYPE = 0xFFFD0002
SIZES = [16, 24, 32, 48, 64]
POLYGON = [(4, 1), (4, 20), (8, 16), (11, 21), (14, 19), (11, 14), (18, 13)]
NAMES = [
    "left_ptr", "default", "pointer", "crosshair", "text", "xterm",
    "hand1", "hand2", "grab", "grabbing", "move", "all-scroll",
    "col-resize", "row-resize", "nwse-resize", "nesw-resize",
    "wait", "progress", "not-allowed", "help", "up-arrow",
]


def make_image(size):
    scale = size / 24.0
    pts = [(x * scale, y * scale) for x, y in POLYGON]

    def inside(x, y):
        result = False
        j = len(pts) - 1
        for i in range(len(pts)):
            xi, yi = pts[i]
            xj, yj = pts[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                result = not result
            j = i
        return result

    mask = [[inside(x + 0.5, y + 0.5) for x in range(size)] for y in range(size)]
    pixels = []
    for y in range(size):
        for x in range(size):
            if not mask[y][x]:
                pixels.append(0)
                continue
            edge = (
                x == 0 or y == 0 or x == size - 1 or y == size - 1
                or not mask[y - 1][x] or not mask[y + 1][x]
                or not mask[y][x - 1] or not mask[y][x + 1]
            )
            # Red body with a white outline so it stays visible on dark backgrounds.
            pixels.append(0xFFFFFFFF if edge else 0xFFFF0000)

    xhot = int(4 * scale)
    yhot = int(2 * scale)
    # 36-byte image chunk header: chunk length, type, subtype, version,
    # width, height, xhot, yhot, delay — then premultiplied ARGB pixels.
    return struct.pack(
        "<9I",
        36 + size * size * 4,
        IMAGE_TYPE,
        size,
        1,
        size,
        size,
        xhot,
        yhot,
        0,
    ) + b"".join(struct.pack("<I", p) for p in pixels)


def build_theme():
    home = os.path.expanduser("~")
    theme_dir = os.path.join(home, ".icons", "computer-use-agent")
    cursors = os.path.join(theme_dir, "cursors")
    os.makedirs(cursors, exist_ok=True)

    # 16-byte Xcursor file header: magic, header length, version, TOC count.
    header = b"Xcur" + struct.pack("<III", 16, 0x00010000, len(SIZES))
    toc_pos = 16 + 12 * len(SIZES)
    toc = b""
    body = b""
    for size in SIZES:
        image = make_image(size)
        toc += struct.pack("<III", IMAGE_TYPE, size, toc_pos + len(body))
        body += image
    blob = header + toc + body

    # Xcursor themes look up cursors by bare name (e.g. `cursors/left_ptr`).
    primary = os.path.join(cursors, "left_ptr")
    with open(primary, "wb") as f:
        f.write(blob)
    for name in NAMES:
        if name == "left_ptr":
            continue
        path = os.path.join(cursors, name)
        if not os.path.exists(path):
            os.symlink("left_ptr", path)

    with open(os.path.join(theme_dir, "index.theme"), "w") as f:
        f.write(
            "[Icon Theme]\n"
            "Name=Computer Use Agent\n"
            "Comment=Distinct red pointer shown while the agent controls the desktop\n"
            "Inherits=Adwaita\n"
            "Directories=cursors\n"
        )
    print(theme_dir)


if __name__ == "__main__":
    build_theme()
