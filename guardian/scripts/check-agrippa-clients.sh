#!/usr/bin/env bash
# Local interoperability only. No production accounts, website or signing team.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
node -e 'require("./agrippa-runtime/node_modules/playwright-core")' || {
    echo "Install the locked Node dependencies in agrippa-runtime first." >&2
    exit 2
}
node -e 'require("./native/desktop/node_modules/ws")' || {
    echo "Run npm ci --ignore-scripts --prefix native/desktop first." >&2
    exit 2
}

npm test --prefix native/desktop
node scripts/test-guardian-ui.cjs
node scripts/test-agrippa-desktop.cjs
case "$(uname -s)" in
    Linux|Darwin)
        cargo build --locked -p agrippa-central -p agrippa-device
        if [[ $(uname -s) == Darwin ]] && command -v swiftc >/dev/null; then
            peer=build/model-sync-tests
            mkdir -p "$peer"
            cp target/debug/agrippa-device "$peer/agrippa-device"
            swiftc -parse-as-library -D AGRIPPA_BUNDLED -framework AppKit -framework Security \
                native/macos/{GuardianMode,ConversationStore,DesktopStore,ManagedConversation}.swift \
                native/macos/{CredentialVault,AgrippaConnection}.swift native/macos/tests/ModelSyncInterop.swift \
                -o "$peer/interop"
            AGRIPPA_TEST_MODEL_PEER="$PWD/$peer/interop" node scripts/test-agrippa-model-sync.cjs
        else
            node scripts/test-agrippa-model-sync.cjs
        fi
        node native/desktop/tests/ui/model-sync.cjs
        node scripts/test-agrippa-portal.cjs
        for language in --en --zh; do
            node scripts/test-agrippa-mobile.cjs --terminal target/debug/agrippa-device target/debug/agrippa-central "$language"
        done
        ;;
    *)
        cargo test --locked -p agrippa-device --bin agrippa-device
        echo "The local account server and interactive terminal tests run on Linux or macOS."
        echo "Run test-native-desktop.py on both Windows archives after packaging."
        ;;
esac
echo "Agrippa shared desktop and browser checks passed."

if [[ $(uname -s) == Darwin ]] && command -v swiftc >/dev/null; then
    tools=build/agrippa-v3/tools
    mkdir -p "$tools"
    swiftc -parse-as-library \
        native/macos/{GuardianMode,ConversationStore,DesktopStore,ManagedConversation}.swift \
        native/macos/{CompanionHost,CompanionProtocol}.swift \
        native/macos/tests/OnlineDesktopFixture.swift -o "$tools/online-fixture"
    swiftc -parse-as-library -D DEBUG native/macos/CompanionProtocol.swift \
        native/ios/Sources/{AccountClient,ChatModel,PreviewDesktop}.swift \
        scripts/MobileIntegration.swift -o "$tools/mobile-integration"
    node scripts/test-agrippa-mobile.cjs
    node scripts/test-agrippa-mobile.cjs --swift-host
    node scripts/test-agrippa-mobile.cjs --terminal target/debug/agrippa-device target/debug/agrippa-central --swift-host
    node scripts/test-agrippa-portal.cjs --swift-host
    echo 'Agrippa Apple client interoperability passed.'
fi
