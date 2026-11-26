#!/usr/bin/env python3
"""Generate a subtle dark slate gradient wallpaper for the virtual desktop."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

DEST = Path("/opt/wallpaper.png")
WIDTH, HEIGHT = 1280, 800


def main():
    gradient = Image.new("RGB", (1, HEIGHT))
    pixels = []
    for y in range(HEIGHT):
        t = y / (HEIGHT - 1)
        pixels.append((
            int(0x0F + (0x1E - 0x0F) * t),
            int(0x17 + (0x29 - 0x17) * t),
            int(0x2A + (0x3B - 0x2A) * t),
        ))
    gradient.putdata(pixels)
    image = gradient.resize((WIDTH, HEIGHT))
    draw = ImageDraw.Draw(image)
    try:
        title_font = ImageFont.truetype(
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 32
        )
        caption_font = ImageFont.truetype(
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 16
        )
    except OSError:
        title_font = caption_font = ImageFont.load_default()
    color = (148, 163, 184)

    def center(text, font, top):
        try:
            left, top_b, right, bottom = draw.textbbox((0, 0), text, font=font)
            text_w, text_h = right - left, bottom - top_b
            offset = top_b
        except Exception:
            text_w, text_h = draw.textsize(text, font=font)
            offset = 0
        draw.text(((WIDTH - text_w) / 2, top - offset), text, font=font, fill=color)

    center("My Assistants", title_font, 340)
    center("Desktop is ready", caption_font, 390)
    DEST.parent.mkdir(parents=True, exist_ok=True)
    image.save(DEST)


if __name__ == "__main__":
    main()
