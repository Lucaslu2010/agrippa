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
        tools=$(mktemp -d "${TMPDIR:-/tmp}/agrippa-client-check.XXXXXXXX")
        trap 'rm -rf -- "$tools"' EXIT
        export AGRIPPA_TEST_TOOLS="$tools"
        export AGRIPPA_TEST_MODEL_DEVICE="$tools/agrippa-device"
        export AGRIPPA_TEST_MODEL_CENTRAL="$tools/agrippa-central"
        python3 -B scripts/build-agrippa-go.py central --out "$AGRIPPA_TEST_MODEL_CENTRAL"
        python3 -B scripts/build-agrippa-go.py device --out "$AGRIPPA_TEST_MODEL_DEVICE"
        if [[ $(uname -s) == Darwin ]] && command -v swiftc >/dev/null; then
            swiftc -parse-as-library -D AGRIPPA_BUNDLED -framework AppKit -framework Security \
                native/macos/{GuardianMode,ConversationStore,DesktopStore,ManagedConversation}.swift \
                native/macos/{CredentialVault,AgrippaConnection}.swift native/macos/tests/ModelSyncInterop.swift \
                -o "$tools/interop"
            AGRIPPA_TEST_MODEL_PEER="$tools/interop" node scripts/test-agrippa-model-sync.cjs
        else
            node scripts/test-agrippa-model-sync.cjs
        fi
        node native/desktop/tests/ui/model-sync.cjs
        AGRIPPA_REVIEW="$tools/media" node native/desktop/tests/ui/heartbeat-journey.cjs
        if [[ $(uname -s) == Darwin ]] && command -v swiftc >/dev/null; then
            swiftc -parse-as-library -D DEBUG native/macos/CompanionProtocol.swift \
                native/ios/Sources/{AccountClient,ChatModel,PreviewDesktop,MobileNotice}.swift \
                native/ios/Integration/HeartbeatClient.swift -o "$tools/heartbeat-client"
            AGRIPPA_TEST_SWIFT_CLIENT="$tools/heartbeat-client" node scripts/test-heartbeat-portal.cjs --local
        else
            node scripts/test-heartbeat-portal.cjs --local
        fi
        node scripts/test-agrippa-portal.cjs
        for language in --en --zh; do
            node scripts/test-agrippa-mobile.cjs --terminal "$AGRIPPA_TEST_MODEL_DEVICE" "$AGRIPPA_TEST_MODEL_CENTRAL" "$language"
        done
        ;;
    *)
        go -C go test -mod=readonly ./internal/device ./internal/terminalchat
        echo "The local account server and interactive terminal tests run on Linux or macOS."
        echo "Run test-native-desktop.py on both Windows archives after packaging."
        ;;
esac
echo "Agrippa shared desktop and browser checks passed."

if [[ $(uname -s) == Darwin ]] && command -v swiftc >/dev/null; then
    swiftc -parse-as-library \
        native/macos/{GuardianMode,ConversationStore,DesktopStore,ManagedConversation}.swift \
        native/macos/{CompanionHost,CompanionProtocol}.swift \
        native/macos/tests/OnlineDesktopFixture.swift -o "$tools/online-fixture"
    swiftc -parse-as-library -D DEBUG native/macos/CompanionProtocol.swift \
        native/ios/Sources/{AccountClient,ChatModel,PreviewDesktop,MobileNotice}.swift \
        scripts/MobileIntegration.swift -o "$tools/mobile-integration"
    node scripts/test-agrippa-mobile.cjs
    node scripts/test-agrippa-mobile.cjs --swift-host
    node scripts/test-agrippa-mobile.cjs --terminal "$AGRIPPA_TEST_MODEL_DEVICE" "$AGRIPPA_TEST_MODEL_CENTRAL" --swift-host
    node scripts/test-agrippa-portal.cjs --swift-host
    echo 'Agrippa Apple client interoperability passed.'
fi
