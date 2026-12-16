//! Companion messages carry an instant. The machine reading the chat owns
//! the time zone and clock format, independent of the --zh/--en switches.

pub(super) fn local_time(ms: i64) -> Option<String> {
    if !(1..=253_402_300_799_999).contains(&ms) {
        return None;
    }
    format_local(ms)
}

#[cfg(target_os = "macos")]
fn format_local(ms: i64) -> Option<String> {
    use core_foundation_sys::{
        base::CFRelease,
        date::kCFAbsoluteTimeIntervalSince1970,
        date_formatter::*,
        locale::CFLocaleCopyCurrent,
        string::{CFStringGetCString, kCFStringEncodingUTF8},
    };
    use std::{ffi::CStr, ptr::null};

    // SAFETY: each Copy/Create reference is checked and released once. The
    // returned time is copied into an owned buffer before releasing the string.
    unsafe {
        let locale = CFLocaleCopyCurrent();
        if locale.is_null() {
            return None;
        }
        let fmt = CFDateFormatterCreate(
            null(),
            locale,
            kCFDateFormatterNoStyle,
            kCFDateFormatterShortStyle,
        );
        CFRelease(locale.cast());
        if fmt.is_null() {
            return None;
        }
        let instant = ms as f64 / 1_000.0 - kCFAbsoluteTimeIntervalSince1970;
        let value = CFDateFormatterCreateStringWithAbsoluteTime(null(), fmt, instant);
        CFRelease(fmt.cast());
        if value.is_null() {
            return None;
        }
        let mut buf = [0u8; 128];
        let ok = CFStringGetCString(
            value,
            buf.as_mut_ptr().cast(),
            buf.len() as _,
            kCFStringEncodingUTF8,
        );
        CFRelease(value.cast());
        if ok == 0 {
            return None;
        }
        Some(
            CStr::from_bytes_until_nul(&buf)
                .ok()?
                .to_str()
                .ok()?
                .to_owned(),
        )
    }
}

#[cfg(windows)]
fn format_local(ms: i64) -> Option<String> {
    use std::ptr::null;
    use windows_sys::Win32::{
        Foundation::{FILETIME, SYSTEMTIME},
        Globalization::{GetTimeFormatEx, TIME_NOSECONDS},
        System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTimeEx},
    };
    // FILETIME counts 100 ns ticks since 1601-01-01 UTC.
    let ticks = (ms as u64 + 11_644_473_600_000) * 10_000;
    let file = FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    };
    let (mut utc, mut local) = (SYSTEMTIME::default(), SYSTEMTIME::default());
    let mut text = [0u16; 128];
    // SAFETY: all outputs point to live storage. Null locale, zone, and
    // format select the user's Windows settings, including regional overrides.
    let len = unsafe {
        if FileTimeToSystemTime(&file, &mut utc) == 0
            || SystemTimeToTzSpecificLocalTimeEx(null(), &utc, &mut local) == 0
        {
            return None;
        }
        GetTimeFormatEx(
            null(),
            TIME_NOSECONDS,
            &local,
            null(),
            text.as_mut_ptr(),
            text.len() as _,
        )
    };
    (len > 1).then(|| String::from_utf16_lossy(&text[..len as usize - 1]))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn format_local(ms: i64) -> Option<String> {
    use std::{mem::MaybeUninit, sync::OnceLock};
    static HOUR12: OnceLock<bool> = OnceLock::new();
    let seconds = (ms / 1_000).try_into().ok()?;
    let mut time = MaybeUninit::<libc::tm>::uninit();
    // SAFETY: localtime_r writes the supplied tm on success and keeps no references.
    let time = unsafe {
        if libc::localtime_r(&seconds, time.as_mut_ptr()).is_null() {
            return None;
        }
        time.assume_init()
    };
    Some(short_time(
        time.tm_hour,
        time.tm_min,
        *HOUR12.get_or_init(hour12),
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn hour12() -> bool {
    use std::process::Command;
    // The static musl build cannot read the distro's locale archive itself.
    // Ask the installed locale tools once, without launching a shell.
    let desktop = std::env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .to_lowercase();
    let schema = if desktop.contains("cinnamon") {
        Some("org.cinnamon.desktop.interface")
    } else if ["gnome", "unity", "pantheon"]
        .iter()
        .any(|name| desktop.contains(name))
    {
        Some("org.gnome.desktop.interface")
    } else {
        None
    };
    if let Some(schema) = schema
        && let Ok(result) = Command::new("/usr/bin/gsettings")
            .args(["get", schema, "clock-format"])
            .output()
        && result.status.success()
    {
        match String::from_utf8_lossy(&result.stdout).trim() {
            "'12h'" => return true,
            "'24h'" => return false,
            _ => {}
        }
    }
    Command::new("/usr/bin/locale")
        .arg("t_fmt")
        .output()
        .is_ok_and(|output| {
            let fmt = String::from_utf8_lossy(&output.stdout);
            output.status.success()
                && ["%r", "%I", "%l", "%p", "%P"]
                    .iter()
                    .any(|token| fmt.contains(token))
        })
}

#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn short_time(hour: i32, minute: i32, hour12: bool) -> String {
    if hour12 {
        let period = if hour < 12 { "AM" } else { "PM" };
        format!("{}:{minute:02} {period}", (hour + 11) % 12 + 1)
    } else {
        format!("{hour:02}:{minute:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_clock_ignores_missing_and_invalid_instants() {
        assert!(local_time(1_800_000_000_000).is_some_and(|time| !time.is_empty()));
        for invalid in [0, -1, i64::MAX] {
            assert!(local_time(invalid).is_none());
        }
    }

    #[test]
    fn midnight_and_noon_use_the_right_period() {
        assert_eq!(short_time(0, 4, true), "12:04 AM");
        assert_eq!(short_time(12, 4, true), "12:04 PM");
        assert_eq!(short_time(21, 8, true), "9:08 PM");
        assert_eq!(short_time(0, 4, false), "00:04");
    }
}
