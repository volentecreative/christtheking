"""Re-render every branded thumbnail card from the saved source frames.

    python sermon/rebuild_cards.py ~/"CTK Sermons/thumbnail-cards/sources" OUT_DIR

The sources folder holds manifest.json (title, short_title, speaker, kind, CMS item)
and frames/<youtube-id>.jpg. Change thumbnail_card.py, run this, then upload OUT_DIR.
"""
import json, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

here = Path(__file__).parent
src, out = Path(sys.argv[1]).expanduser(), Path(sys.argv[2]).expanduser()
out.mkdir(parents=True, exist_ok=True)


def render(m):
    cmd = [sys.executable, str(here / 'thumbnail_card.py'), str(src / m['frame']), '--title', m['title'],
           '--speaker', m['speaker'], '--kind', m['kind'], '-o', str(out / f"{m['yt']}.jpg")]
    if m.get('short_title'):
        cmd += ['--short-title', m['short_title']]
    if m.get('face_x') is not None:
        cmd += ['--face-x', str(m['face_x'])]
    if m.get('nudge'):
        cmd += ['--nudge', *map(str, m['nudge'])]
    r = subprocess.run(cmd, capture_output=True, text=True)
    return m['title'], r.returncode


with ThreadPoolExecutor(6) as pool:
    for title, code in pool.map(render, json.loads((src / 'manifest.json').read_text())):
        print('ok  ' if code == 0 else 'FAIL', title)
