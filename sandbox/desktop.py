from pathlib import Path
from typing import Any

from .log_utils import log_exception


_BROWSER_RULE = """[app] (name=Navigator) (class=[Cc]amoufox)
  [Deco]       {NONE}
  [Maximized]  {yes}
  [Fullscreen] {yes}
[end]
"""


def configure_browser_desktop(apps: Path = Path("/home/sandbox/.fluxbox/apps")) -> None:
    if not apps.is_file():
        return
    try:
        current = apps.read_text(encoding="utf-8")
        if _BROWSER_RULE in current:
            return
        updated = apps.with_name("apps.tmp")
        updated.write_text(_BROWSER_RULE + current, encoding="utf-8")
        updated.replace(apps)
    except OSError as exc:
        log_exception("configure_browser_desktop", exc)
