"""Build a confined, fresh Python invocation for a desktop project analysis."""

import re
import shlex
import stat
import subprocess
import sys
import sysconfig
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path


_PYTHON_WORD = r"(?P<python>python3?|/[\w./+-]+|'/[^'\n]+'|\"/[^\"$`\\\n]+\")"
_HEREDOC = re.compile(
    r"(?:(?P<cd>cd [^\n]+?)\s*&&\s*)?"
    + _PYTHON_WORD + r"[ \t]+-[ \t]+<<[ \t]*'(?P<delimiter>[A-Za-z_]\w*)'[ \t]*"
)
_INLINE = re.compile(
    r"(?:(?P<cd>cd [^\n]+?)\s*&&\s*)?"
    + _PYTHON_WORD + r"[ \t]+-c[ \t]+(?P<source>'[^']*'|\"(?:[^\"$`\\]|\\[^\n])*\")[ \t]*"
)
_SHELL_SYNTAX = re.compile(r"[;&|<>()`$\\~*?\[\]{}!#]")
_FRAMEWORK_VERSIONS = Path("/Library/Frameworks/Python.framework/Versions")
_PROFILE = """
(version 1)
(deny default)
(allow process-exec (literal (param "PYTHON")))
(allow file-read-metadata)
(allow file-read* (subpath (param "PROJECT")) (subpath (param "PYTHON_ROOT"))
    (subpath (param "PYTHON_STDLIB")) (subpath "/System/Library")
    (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/urandom"))
(allow file-map-executable (subpath (param "PYTHON_ROOT"))
    (subpath (param "PYTHON_STDLIB")) (subpath "/System/Library") (subpath "/usr/lib"))
(allow sysctl-read)
"""
_ENV = {"PATH": "/usr/bin:/bin"}


@dataclass(frozen=True)
class ReadonlyPython:
    argv: tuple[str, ...]
    cwd: Path

    def spawn(self) -> subprocess.Popen:
        return subprocess.Popen(
            self.argv, cwd=self.cwd, env=_ENV, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True,
            text=True, encoding="utf-8", errors="replace",
        )


def _parse_python(command: str) -> tuple[str, str, str] | None:
    if len(command) > 32_768 or "\x00" in command or "\r" in command:
        return None
    match = _INLINE.fullmatch(command.removesuffix("\n"))
    if match:
        quoted = match["source"]
        source = quoted[1:-1]
        if quoted[0] == '"':
            source = re.sub(r'\\(["$`\\])', r'\1', source)
    else:
        header, _, body = command.partition("\n")
        match = _HEREDOC.fullmatch(header)
        if not match:
            return None
        lines = body.rstrip("\n").split("\n")
        delimiter = match["delimiter"]
        if len(lines) < 2 or lines[-1] != delimiter or delimiter in lines[:-1]:
            return None
        source = "\n".join(lines[:-1])
    directory = ""
    if cd := match["cd"]:
        if _SHELL_SYNTAX.search(cd):
            return None
        try:
            words = shlex.split(cd)
        except ValueError:
            return None
        if len(words) != 2 or words[1].startswith("-"):
            return None
        directory = words[1]
    executable = shlex.split(match["python"])[0]
    if not re.fullmatch(r"python(?:3(?:\.\d+)?)?", Path(executable).name):
        return None
    return executable, directory, source


def _system_owned(path: Path) -> bool:
    import grp

    info = path.stat()
    if info.st_uid != 0 or info.st_mode & stat.S_IWOTH:
        return False
    # The python.org installer grants write access to macOS administrators
    # on some framework files and directories.
    if not info.st_mode & stat.S_IWGRP:
        return True
    try:
        return grp.getgrgid(info.st_gid).gr_name in {"admin", "wheel"}
    except KeyError:
        return False


def _python_installation(executable: str) -> tuple[Path, Path, Path] | None:
    if executable in {"python", "python3"}:
        return (Path(sys.executable).resolve(strict=True), Path(sys.base_prefix).resolve(strict=True),
                Path(sysconfig.get_path("stdlib")).resolve(strict=True))

    # Absolute launchers such as /usr/local/bin/python3 are common. Resolve
    # aliases first and admit only a system-owned Python framework installation.
    python = Path(executable).resolve(strict=True)
    if not python.is_relative_to(_FRAMEWORK_VERSIONS):
        return None
    parts = python.relative_to(_FRAMEWORK_VERSIONS).parts
    if len(parts) != 3:
        return None
    version, bin_name, name = parts
    if (not re.fullmatch(r"3\.\d+", version) or bin_name != "bin"
            or name not in {"python3", f"python{version}"} or not python.is_file()):
        return None
    root = _FRAMEWORK_VERSIONS / version
    stdlib = (root / "lib" / f"python{version}").resolve(strict=True)
    if not stdlib.is_dir() or not stdlib.is_relative_to(root):
        return None
    # Validate the canonical paths, not the user-writable symlink that named them.
    if not all(_system_owned(path) for path in (
        python, python.parent, stdlib, stdlib.parent, root,
        _FRAMEWORK_VERSIONS, _FRAMEWORK_VERSIONS.parent, *_FRAMEWORK_VERSIONS.parent.parents,
    )):
        return None
    return python, root, stdlib


def is_readonly_python_candidate(command: str) -> bool:
    return sys.platform == "darwin" and _parse_python(command) is not None


@lru_cache(maxsize=32)
def _can_launch(argv: tuple[str, ...], cwd: Path) -> bool:
    try:
        result = subprocess.run(
            [*argv, "-c", "print('ready')"], cwd=cwd, env=_ENV, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0 and result.stdout == b"ready\n"


def readonly_python_command(command: str, workspace: str, cwd: str) -> ReadonlyPython | None:
    if sys.platform != "darwin" or not (parsed := _parse_python(command)):
        return None
    executable, directory, source = parsed
    try:
        project = Path(workspace).resolve(strict=True)
        start = Path(cwd).resolve(strict=True)
        target = (start / directory).resolve(strict=True) if directory else start
        home = Path.home().resolve()
        if (not project.is_dir() or not target.is_dir()
                or home.is_relative_to(project)
                or (not Path(directory).is_absolute() and not start.is_relative_to(project))
                or not target.is_relative_to(project)):
            return None
        if not (installation := _python_installation(executable)):
            return None
        python, python_root, stdlib = installation
    except (OSError, RuntimeError, ValueError):
        return None
    argv = (
        "/usr/bin/sandbox-exec", "-p", _PROFILE,
        "-D", f"PROJECT={project}", "-D", f"PYTHON_ROOT={python_root}",
        "-D", f"PYTHON_STDLIB={stdlib}", "-D", f"PYTHON={python}",
        str(python), "-I", "-S", "-B", "-u",
    )
    if not _can_launch(argv, target):
        return None
    # Keep the standard library ahead of project modules. Load ordinary installed
    # packages from this interpreter without running site startup hooks.
    startup = (
        "import os, sys\n"
        "sys.path.extend((os.getcwd(), sys.argv[1]))\n"
        "source = sys.argv[2]\n"
        "sys.argv[:] = ['-']\n"
        "exec(compile(source, '<stdin>', 'exec'), globals())\n"
    )
    return ReadonlyPython((*argv, "-c", startup, str(stdlib / "site-packages"), source), target)
