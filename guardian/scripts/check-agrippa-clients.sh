#!/usr/bin/env bash
# Local interoperability only. No production accounts, website or signing team.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ $(uname -s) != Darwin ]]; then
    echo "The desktop peer requires macOS with Swift and CryptoKit." >&2
    exit 2
fi
node -e 'require("./hermes-agent/node_modules/playwright-core")' || {
    echo "Install the locked Node dependencies in hermes-agent first." >&2
    exit 2
}
tools=build/agrippa-v2/tools
mkdir -p "$tools"
cargo build --locked -p agrippa-central -p agrippa-device
swiftc -parse-as-library \
    native/macos/{GuardianMode,ConversationStore,DesktopStore,ManagedConversation}.swift \
    native/macos/{CompanionHost,CompanionProtocol}.swift \
    native/macos/tests/PairedDesktopFixture.swift -o "$tools/paired-fixture"
swiftc -parse-as-library -D DEBUG native/macos/CompanionProtocol.swift \
    native/ios/Sources/{AccountClient,ChatModel,PreviewDesktop}.swift \
    scripts/MobileIntegration.swift -o "$tools/mobile-integration"
node scripts/test-agrippa-desktop.cjs
node scripts/test-agrippa-portal.cjs
node scripts/test-agrippa-mobile.cjs
node scripts/test-agrippa-mobile.cjs --terminal
echo 'Agrippa desktop, browser, mobile and terminal interoperability passed.'
