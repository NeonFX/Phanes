"""Gera os bitmaps do instalador NSIS (identidade escura/dourada do Creative Studio).

Uso:  python scripts/installer-assets/generate.py
Saída: sidebar.bmp (164x314, páginas de boas-vindas/conclusão) e header.bmp (150x57).
Requer Pillow. Os .bmp gerados ficam versionados; rode de novo apenas se o ícone mudar.
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
ICON = HERE.parent.parent / "src-tauri" / "icons" / "icon.png"

BG_TOP = (13, 13, 15)
BG_BOTTOM = (27, 21, 13)
GOLD = (238, 184, 121)
TEXT = (233, 232, 228)
MUTED = (154, 152, 146)
PANEL = (21, 21, 24)


def font(name, size):
    for candidate in (name, "segoeui.ttf", "arial.ttf"):
        try:
            return ImageFont.truetype(candidate, size)
        except OSError:
            continue
    return ImageFont.load_default()


def gradient(size, top, bottom):
    w, h = size
    img = Image.new("RGB", size, top)
    px = img.load()
    for y in range(h):
        t = y / max(1, h - 1)
        row = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        for x in range(w):
            px[x, y] = row
    return img


def paste_icon(canvas, size, xy):
    icon = Image.open(ICON).convert("RGBA").resize((size, size), Image.LANCZOS)
    canvas.paste(icon, xy, icon)


def centered(draw, y, text, fnt, fill, width):
    w = draw.textlength(text, font=fnt)
    draw.text(((width - w) / 2, y), text, font=fnt, fill=fill)


def sidebar():
    scale = 4  # desenha em alta resolução e reduz para suavizar texto e ícone
    w, h = 164 * scale, 314 * scale
    img = gradient((w, h), BG_TOP, BG_BOTTOM)
    draw = ImageDraw.Draw(img)
    icon_size = 84 * scale
    paste_icon(img, icon_size, ((w - icon_size) // 2, 52 * scale))
    centered(draw, 150 * scale, "Creative Studio", font("seguisb.ttf", 17 * scale), TEXT, w)
    line_w = 28 * scale
    draw.rectangle([(w - line_w) // 2, 180 * scale, (w + line_w) // 2, 180 * scale + scale], fill=GOLD)
    centered(draw, 190 * scale, "Edição de vídeo", font("segoeui.ttf", 10 * scale), MUTED, w)
    centered(draw, 204 * scale, "e produção por agentes", font("segoeui.ttf", 10 * scale), MUTED, w)
    centered(draw, 288 * scale, "DESKTOP", font("seguisb.ttf", 8 * scale), (107, 106, 102), w)
    img.resize((164, 314), Image.LANCZOS).save(HERE / "sidebar.bmp", "BMP")


def header():
    scale = 4
    w, h = 150 * scale, 57 * scale
    img = Image.new("RGB", (w, h), PANEL)
    icon_size = 38 * scale
    paste_icon(img, icon_size, (w - icon_size - 12 * scale, (h - icon_size) // 2))
    img.resize((150, 57), Image.LANCZOS).save(HERE / "header.bmp", "BMP")


if __name__ == "__main__":
    sidebar()
    header()
    print("ok:", HERE / "sidebar.bmp", HERE / "header.bmp")
