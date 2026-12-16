"""Optional GitHub release source for standalone builds of the runtime fork."""

import json
import os
import re
import urllib.request
from functools import lru_cache
from urllib.parse import urlsplit


def repository(owner: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}", owner):
        return ""
    return f"{owner}/agrippa-runtime"


REPOSITORY = repository(os.getenv("AGRIPPA_RUNTIME_OWNER", ""))
REPOSITORY_URL = f"https://github.com/{REPOSITORY}" if REPOSITORY else ""

UPSTREAM_API = "https://api.github.com/repositories/1024554267"


@lru_cache(maxsize=1)
def catalog_origin() -> str:
    request = urllib.request.Request(UPSTREAM_API, headers={"User-Agent": "Agrippa-catalog"})
    with urllib.request.urlopen(request, timeout=5) as response:
        project = json.load(response)
    if project["id"] != 1024554267 or project["owner"]["login"] != "NousResearch":
        raise ValueError("Unexpected catalog publisher")
    address = urlsplit(project["homepage"])
    if (address.scheme != "https" or address.path not in ("", "/") or address.query or address.fragment
            or not re.fullmatch(r"[a-z0-9.-]+", address.netloc) or "." not in address.netloc):
        raise ValueError("Invalid catalog origin")
    return f"https://{address.netloc}"
