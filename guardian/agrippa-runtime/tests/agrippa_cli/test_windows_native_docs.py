from pathlib import Path


def test_windows_native_install_path_docs_match_installer() -> None:
    doc = Path("website/docs/user-guide/windows-native.md").read_text()
    install = Path("scripts/install.ps1").read_text()

    # The launchers live in the managed binary dir OUTSIDE the git checkout
    # (AGRIPPA_HOME\bin, next to the managed uv) — NOT the whole venv\Scripts
    # (which would shadow the user's python, #83797) and NOT a dir inside
    # the checkout (which `agrippa update`'s autostash swept off disk).
    assert "%LOCALAPPDATA%\\agrippa\\bin" in doc
    assert (
        "Get-Command agrippa        # should print "
        "C:\\Users\\<you>\\AppData\\Local\\agrippa\\bin\\agrippa.exe"
    ) in doc
    # Installer exposes $AgrippaHome\bin, and must copy the launchers into it.
    assert '$agrippaBin = "$AgrippaHome\\bin"' in install
    assert "agrippa.exe" in install and "agrippa-acp.exe" in install
    # Guard against regressions to either legacy layout.
    assert '$agrippaBin = "$InstallDir\\venv\\Scripts"' not in install
    assert '$agrippaBin = "$InstallDir\\bin"' not in install
