"""Render the idle desktop at the native dimensions of the virtual display."""
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw, ImageFont

WIDTH, HEIGHT = 1280, 800
FONTS = Path('/usr/share/fonts/truetype/dejavu')


def font(size, bold=False):
    face = 'DejaVuSans-Bold.ttf' if bold else 'DejaVuSans.ttf'
    return ImageFont.truetype(str(FONTS / face), size)


def mix(first, second, amount):
    return tuple(round(a + (b - a) * amount) for a, b in zip(first, second))


def fitted_title(draw, name):
    for size in (62, 52, 44, 36):
        face = font(size, bold=True)
        if draw.textlength(name, font=face) <= 740:
            return name, face
    while draw.textlength(name + '…', font=face) > 740:
        name = name[:-1]
    return name + '…', face


def render(name, accent):
    tint = ImageColor.getrgb(accent)
    if tint == (0, 0, 0):
        tint = (181, 167, 145)
    ink = (248, 245, 240)
    base = (16, 16, 21)
    bright = mix(tint, ink, .38)
    center_x, center_y = WIDTH // 2, 310

    # The broad falloff is generated at reduced resolution, then drawn under the crisp details.
    glow = Image.new('RGB', (WIDTH // 4, HEIGHT // 4))
    glow.putdata([
        mix(base, tint, .38 * max(0, 1 - (((x - 160) / 178) ** 2 + ((y - 76) / 143) ** 2)) ** 2)
        for y in range(glow.height) for x in range(glow.width)
    ])
    image = glow.resize((WIDTH, HEIGHT), Image.Resampling.BICUBIC)
    draw = ImageDraw.Draw(image)

    points = mix(base, tint, .27)
    for y in range(32, HEIGHT, 32):
        for x in range(32, WIDTH, 32):
            draw.ellipse((x, y, x + 1, y + 1), fill=points)
    for radius, opacity in ((162, .41), (215, .30), (275, .22), (345, .15)):
        draw.ellipse((center_x - radius, center_y - radius, center_x + radius, center_y + radius),
                     outline=mix(base, tint, opacity), width=1)

    tile = (center_x - 55, center_y - 55, center_x + 55, center_y + 55)
    draw.rounded_rectangle(tile, radius=30, fill=mix(base, tint, .33),
                           outline=mix(base, bright, .55), width=2)
    initials = ''.join(word[0] for word in name.split()[:2]).upper()[:2]
    draw.text((center_x, center_y), initials, font=font(46, bold=True), fill=ink, anchor='mm')

    draw.rounded_rectangle((224, 391, 1056, 536), radius=32, fill=mix(base, tint, .10),
                           outline=mix(base, tint, .34), width=1)
    title, title_face = fitted_title(draw, name)
    draw.text((center_x, 453), title, font=title_face, fill=ink, anchor='mm')
    draw.text((center_x, 507), 'Desktop ready', font=font(20), fill=bright, anchor='mm')

    draw.rounded_rectangle((439, 704, 841, 755), radius=25, fill=base,
                           outline=mix(base, tint, .38), width=1)
    draw.text((center_x, 729), 'Right-click for Browser or Terminal', font=font(19),
              fill=mix(ink, tint, .21), anchor='mm')
    return image
