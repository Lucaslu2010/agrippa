# Agrippa for iPhone and iPad

The native SwiftUI companion supports iOS and iPadOS 17 or later. It connects to a paired, online Mac running Agrippa; it is not a standalone agent runtime. The [website](https://agrippa.wh1spered.com) provides account management and browser chat.

## Pair and chat

1. Configure a model on the Mac. In its connection settings, sign in to an Agrippa account and enable device pairing.
2. Sign in to the same account on the iPhone or iPad, select the online Mac and enter its pairing code.
3. Choose a shared conversation. When sending from a desktop work session, the Mac starts a separate text conversation using up to 20 recent completed exchanges. Long content may be excerpted and the model provider receives that text.
4. Stop sharing on the Mac when access is no longer needed.

The companion displays user and assistant text; tools, file operations and approvals remain on the Mac. A paired, online Mac and a configured model are required for generated replies. Sign-in uses a device-local Keychain item; pairing information and drafts are held in memory. Consult the release notes for the distribution and signing status of any downloadable build.

## Build and test

Open `Agrippa.xcodeproj` in Xcode and select the `Agrippa` scheme. `project.yml` is the XcodeGen project specification. A physical iPhone or iPad build requires your own Apple development team and appropriate provisioning; a simulator build is not an installable device release. The project does not include a team identifier or provisioning profile.

For a simulator build from this directory:

```sh
xcodebuild -project Agrippa.xcodeproj -scheme Agrippa -configuration Release -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

The `Tests/` and `UITests/` directories contain client tests. The workspace's `scripts/check-agrippa-clients.sh` runs local companion integration checks when its prerequisites are installed. Device distribution, signatures and live interoperability require separate validation.
