"""Bootstrap the bundled Agrippa runtime with only its own import paths."""
import os
from pathlib import Path
import site
import sys


def prepare():
    root = Path(__file__).resolve().parent
    if not sys.flags.isolated or not sys.flags.no_site:
        raise SystemExit("Launch with Agrippa's isolated interpreter")
    packages = Path(os.environ.pop("AGRIPPA_TUI_PACKAGES", root / "packages"))
    source = Path(os.environ.pop("AGRIPPA_TUI_SOURCE", root / "source"))
    site.addsitedir(str(packages))
    sys.path.insert(0, str(source))
    os.environ['SSL_CERT_FILE'] = str(packages / 'certifi/cacert.pem')
    if os.name == 'nt':
        # Python children and JSON-lines RPC must use the same encoding on non-UTF-8 PCs.
        os.environ['PYTHONUTF8'] = '1'


if __name__ == '__main__':
    prepare()
    if sys.argv[1:2] == ['--routing-stdin']:
        from guardian_harness.blocks import atomic_private, private_dir
        sys.argv.pop(1)
        config = sys.stdin.buffer.read(128 * 1024 + 1)
        if not config or len(config) > 128 * 1024:
            raise SystemExit('Invalid desktop routing configuration')
        home = private_dir(Path(os.environ['GUARDIAN_HARNESS_HOME']))
        atomic_private(home / 'guardian-routing.yaml', config)
        os.chdir(home)
    from guardian_harness.bootstrap import main
    main()
