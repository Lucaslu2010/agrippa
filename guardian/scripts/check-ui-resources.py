#!/usr/bin/env python3
"""Check the local assets the shipped WebView actually references, without running JS."""
from __future__ import annotations

import argparse
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit


class Resources(HTMLParser):
    def __init__(self):
        super().__init__()
        self.references = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script' and 'src' in attrs:
            self.references.append(attrs['src'])
        elif tag == 'link' and attrs.get('rel') == 'stylesheet':
            self.references.append(attrs.get('href', ''))


def check(resources: Path, source: Path | None = None):
    resources = resources.resolve(strict=True)
    page = resources / 'GuardianUI.html'
    parser = Resources()
    parser.feed(page.read_text(encoding='utf-8'))
    if not parser.references:
        raise ValueError('UI has no bundled script or stylesheet references')
    paths = ['GuardianUI.html']
    for reference in parser.references:
        url = urlsplit(reference)
        relative = PurePosixPath(url.path)
        if (not reference or url.scheme or url.netloc or url.query or url.fragment
                or relative.is_absolute() or '..' in relative.parts
                or '\\' in reference or relative.parts[:1] != ('GuardianUI',)):
            raise ValueError('UI assets must be relative files in GuardianUI/')
        if relative.suffix not in {'.js', '.css'}:
            raise ValueError('unsupported UI asset type')
        paths.append(str(relative))
    if 'GuardianUI/flow.css' in paths:
        paths.append('GuardianUI/mark.png')
    if 'GuardianUI/browser.js' in paths:
        paths.append('GuardianUI/inspect-page.js')
    if 'GuardianUI/vendor/katex.min.js' in paths:
        paths.append('GuardianUI/vendor/LICENSE.katex')
    if 'GuardianUI/terminal.js' in paths:
        paths.extend('GuardianUI/vendor/' + name for name in ('xterm.js', 'addon-fit.js', 'LICENSE.xterm', 'LICENSE.addon-fit'))
    for relative in paths:
        candidate = resources / relative
        if not candidate.is_file() or candidate.is_symlink():
            raise ValueError(f'missing or unsafe UI resource: {relative}')
        if not candidate.resolve(strict=True).is_relative_to(resources):
            raise ValueError('UI resource escapes bundle')
        if source is not None and candidate.read_bytes() != (source / relative).read_bytes():
            raise ValueError(f'bundled UI differs from source: {relative}')
    print(f'Bundled UI resources verified: {len(paths)} files')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('resources', type=Path)
    parser.add_argument('--source', type=Path)
    args = parser.parse_args()
    check(args.resources, args.source)
