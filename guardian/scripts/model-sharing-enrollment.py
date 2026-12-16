"""Exercise Agrippa's real device envelope with fresh, separate test identities.

Only the local test controller consumes stdout through a private pipe. Never
point this at an Agrippa profile. The temporary model key has its own scope.
"""

import base64
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agrippa-runtime"))
from guardian_harness.blocks import Vault


def experiment(data):
    root = Path.cwd()
    if not root.name.startswith("agrippa-sharing-"):
        raise RuntimeError("Requires a disposable model-sharing fixture")
    owner = data["owner"]
    receiver = Vault(root / "model-device-b", owner, "test-desktop-b")
    if data["step"] == "approve":
        sender = Vault(root / "model-device-a", owner, "test-desktop-a")
        assert not receiver.key_ids() and not sender.key_ids()
        kid, key = sender.create_key()
        # Model the user's approval of the exact recipient public key. No
        # server-supplied key is substituted for this trusted test peer.
        wrapped = sender.share(kid, "test-desktop-b", receiver.public_key)
        return {"key": base64.b64encode(key).decode(), "grant": wrapped,
                "pinnedSigner": sender.archive_signing_key}
    if data["step"] != "accept" or receiver.key_ids():
        raise RuntimeError("Unexpected test enrollment state")
    grant = data["grant"]
    # A different key pair, even when claiming B's identifier, cannot open it.
    other = Vault(root / "test-unapproved", owner, "test-desktop-b")
    for target, signer in ((other, data["pinnedSigner"]), (receiver, other.archive_signing_key)):
        try:
            target.accept_share(grant, "test-desktop-a", signer)
        except ValueError as error:
            assert "authentication failed" in str(error)
        else:
            raise AssertionError("Unexpected grant acceptance")
        assert not target.key_ids()
    kid = receiver.accept_share(grant, "test-desktop-a", data["pinnedSigner"])
    return {"key": base64.b64encode(receiver.key(kid)).decode()}


if __name__ == "__main__":
    print(json.dumps(experiment(json.load(sys.stdin))))
