"""Kerned text for Pillow: HarfBuzz works out the glyph positions, Pillow draws each character there.

Plain Pillow (without libraqm) ignores a font's kerning, which leaves gaps like "W oman".
"""
from functools import lru_cache

import uharfbuzz as hb
from PIL import ImageFont


@lru_cache(maxsize=None)
def _hb_font(path):
    face = hb.Face(hb.Blob.from_file_path(path))
    return hb.Font(face), face.upem


@lru_cache(maxsize=None)
def pil_font(path, size):
    return ImageFont.truetype(path, size)


def _shape(text, path, size, tracking=0.0):
    if not text:
        return [], 0.0
    font, upem = _hb_font(path)
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(font, buf, {'kern': True, 'liga': False})
    k = size / upem
    x, placed = 0.0, []
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
        placed.append((info.cluster, x + pos.x_offset * k))
        x += pos.x_advance * k + tracking * size
    return placed, x


def cap_height(path, size):
    return -pil_font(path, size).getbbox('H', anchor='ls')[1]


def width(text, path, size, tracking=0.0):
    return _shape(text, path, size, tracking)[1] - (tracking * size if text else 0)


def draw(d, xy, text, path, size, fill, anchor='la', tracking=0.0):
    """tracking is letter-spacing in em, like CSS letter-spacing."""
    x0, y = xy
    font = pil_font(path, size)
    for cluster, x in _shape(text, path, size, tracking)[0]:
        d.text((x0 + x, y), text[cluster], font=font, fill=fill, anchor=anchor)
