//! The disabled credential path must fail before consuming a secret/JSON arg,
//! loading environment keys, making a connection, or printing supplied content.
#[test]
fn remote_settings_secret_operations_fail_before_argument_parsing_or_connection() {
    for operation in [
        "put-settings-profile",
        "pull-settings-profile",
        "sync-settings-profile",
        "refresh-models",
        "create-provider",
        "update-provider",
        "pause-provider",
        "delete-provider",
        "test-provider",
        "provider-auth-start",
        "provider-auth-poll",
        "provider-auth-disconnect",
    ] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_guardian-client"))
            .arg(operation)
            .arg("NOT_JSON_SENTINEL_SECRET")
            .env_remove("GUARDIAN_KEY")
            .env("GUARDIAN_BUS", "ws://192.0.2.1:1")
            .env("GUARDIAN_SETTINGS_SECRETS", "SENTINEL_ENV_SECRET")
            .output()
            .unwrap();
        assert!(!output.status.success(), "{operation}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("local-settings-only"),
            "{operation}: {stderr}"
        );
        assert!(output.stdout.is_empty());
        assert!(
            !stderr.contains("SENTINEL")
                && !stderr.contains("valid JSON")
                && !stderr.contains("GUARDIAN_KEY is required"),
            "{operation}: {stderr}"
        );
    }
}

#[test]
fn non_secret_model_selection_remains_available() {
    for operation in ["enable-model", "disable-model", "reorder-model"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_guardian-client"))
            .arg(operation)
            .arg("not valid JSON")
            .env_remove("GUARDIAN_KEY")
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("body must be valid JSON"),
            "{operation}: {stderr}"
        );
        assert!(!stderr.contains("local-settings-only"));
    }
}
