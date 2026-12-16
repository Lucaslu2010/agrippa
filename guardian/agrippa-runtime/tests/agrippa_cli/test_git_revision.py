"""Shared revision reader preserves loose/packed/worktree and non-Git behavior."""
import pytest

from agrippa_cli.git_revision import read_git_revision_fingerprint


@pytest.mark.parametrize("kind", ["loose", "packed", "detached", "unresolved", "absent"])
def test_checkout_revision_without_cli_or_subprocess(tmp_path, kind):
    sha = "a" * 40
    if kind == "absent":
        assert read_git_revision_fingerprint(tmp_path) is None
        return
    git = tmp_path / ".git"; git.mkdir()
    branch = "refs/heads/synthetic"
    (git / "HEAD").write_text(sha if kind == "detached" else "ref: " + branch)
    if kind == "loose":
        (git / "refs/heads").mkdir(parents=True)
        (git / branch).write_text(sha)
    elif kind == "packed":
        (git / "packed-refs").write_text("# pack-refs with: peeled\n" + sha + " " + branch + "\n^" + "b" * 40 + "\n")
    ref = "HEAD" if kind == "detached" else branch
    assert read_git_revision_fingerprint(tmp_path) == f"git:{ref}:{'unresolved' if kind == 'unresolved' else sha}"


@pytest.mark.parametrize("packed", [False, True])
def test_worktree_reads_common_refs_and_detects_drift(tmp_path, monkeypatch, packed):
    from gateway import code_skew
    checkout = tmp_path / "worktree"; checkout.mkdir()
    common = tmp_path / "main.git"; common.mkdir()
    workgit = common / "worktrees/synthetic"; workgit.mkdir(parents=True)
    (checkout / ".git").write_text("gitdir: ../main.git/worktrees/synthetic\n")
    (workgit / "commondir").write_text("../..\n")
    branch = "refs/heads/synthetic"
    (workgit / "HEAD").write_text("ref: " + branch)
    ref = common / ("packed-refs" if packed else branch)
    ref.parent.mkdir(parents=True, exist_ok=True)
    def update(sha):
        ref.write_text(sha + " " + branch + "\n" if packed else sha + "\n")
    update("a" * 40)
    monkeypatch.setattr(code_skew, "_PROJECT_ROOT", checkout)
    monkeypatch.setattr(code_skew, "_boot_fingerprint", None)
    code_skew.record_boot_fingerprint()
    assert code_skew.detect_code_skew() is None
    update("b" * 40)
    assert code_skew.detect_code_skew() == ("a" * 10, "b" * 10)
