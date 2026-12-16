"""Select the checkout or installed Agrippa runtime for instrumented local tests."""
import os
from pathlib import Path
import sys
import shutil
import sysconfig


def checkout_launcher(folder: Path) -> list[str]:
    """Use the same isolated bootstrap as a Windows or Linux desktop checkout."""
    source = Path(__file__).resolve().parents[2]
    folder.mkdir()
    launcher = folder / "launch.py"
    shutil.copyfile(source.parent / "native/desktop/launch.py", launcher)
    (folder / "source").symlink_to(source, target_is_directory=True)
    (folder / "packages").symlink_to(Path(sysconfig.get_path("purelib")), target_is_directory=True)
    return [sys.executable, "-I", "-S", "-B", "-u", "-X", "utf8", str(launcher)]


def observer_command(env: dict[str, str], bundle: Path | None) -> list[str]:
    """Keep the same local-only network guard on both interpreter paths."""
    python = sys.executable
    if bundle is not None:
        python = str(bundle / "python-runtime/bin/python3")
        env.update({
            "PYTHONHOME": str(bundle / "python-runtime"),
            "PYTHONPATH": os.pathsep.join(map(str, [bundle / "source", bundle / "python-site-packages"])),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONNOUSERSITE": "1",
            "SSL_CERT_FILE": str(bundle / "python-site-packages/certifi/cacert.pem"),
        })
    return [python, str(Path(__file__).with_name("agrippa_runtime_worker.py"))]
