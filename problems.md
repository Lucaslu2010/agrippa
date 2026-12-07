# Code review findings

This is a historical review. Its dated test results, file locations and UI descriptions describe the reviewed snapshot, not the current implementation.

Review scope: `guardian/native/macos/GuardianUI.html` and `guardian/native/macos/GuardianApp.swift`.

Last verified: 2026-09-16 12:57 CST

## Findings

### Resolved — Former workspace control is now an Agent settings control

- Location: `guardian/native/macos/GuardianUI.html:74,84,94`
- The final render layer removes the obsolete workspace semantics, labels the control as Agent settings, and binds it to the Agent page. Guardian is global by design, so a project chooser is no longer part of the UI.

### Resolved — Session duplication is now wired end to end

- Location: `guardian/native/macos/GuardianUI.html:93`; `guardian/native/macos/GuardianApp.swift:176,404-411`
- The UI sends `session.duplicate`, and native code clones messages into a new session, opens it, and selects it.

### Resolved — Dynamic control handlers are hardened at render time

- Location: `guardian/native/macos/GuardianUI.html:7,11,14,43,56,83,90,96`
- Session/provider controls now look up user-entered titles from current state, auth-code copy reads the current provider object, and model buttons have their inline handlers removed and replaced with event listeners using current state values.

### Resolved — Session rows use separate real buttons

- Location: `guardian/native/macos/GuardianUI.html:7`
- The final session-row renderer uses a real session button and a sibling ellipsis button, removing the nested interactive structure.

### Resolved — Search input is now enabled and filters rows

- Location: `guardian/native/macos/GuardianUI.html:87,92-94`
- The later render wrapper enables the field and filters session rows as the user types. The remaining maintainability concern is the layered function redefinition and headings that remain visible when all rows in a section are filtered out.

### Resolved — Unknown actions have a structured WebView error path

- Location: `guardian/native/macos/GuardianApp.swift:243-245`
- Native code now sends a structured `{action,message}` error to `window.guardian.actionError`; the UI displays it as a transient error notice instead of polluting the conversation transcript.

## Verification

- `cargo test --workspace --quiet` passed: 46 tests passed, 0 failed.
- Current source verification confirms `session.duplicate` is handled by native code, search is enabled at render time, session rows are separate buttons, and all embedded scripts parse.
- A Node syntax check parsed all 14 embedded JavaScript blocks successfully.
- macOS GUI interaction was not directly exercised in this environment. The first sandboxed test run could not bind its localhost socket; the isolated integration test and full workspace suite passed with local network permissions.
