use aws_lc_rs::digest::{SHA256, digest};

use crate::error::Error;

/// `sha256:` followed by the hex SHA-256 of `<machine id>:<application id>`.
///
/// # Example
/// ```
/// let fp = rekey_client::fingerprint_for("4c4c4544-0042", "app_1");
/// assert!(fp.starts_with("sha256:"));
/// assert_eq!(fp.len(), 7 + 64);
/// ```
pub fn fingerprint_for(machine_id: &str, application_id: &str) -> String {
    let hash = digest(&SHA256, format!("{machine_id}:{application_id}").as_bytes());
    let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256:{hex}")
}

/// The fingerprint of this machine for one application.
pub fn machine_fingerprint(application_id: &str) -> Result<String, Error> {
    Ok(fingerprint_for(&machine_id()?, application_id))
}

fn unavailable(detail: impl std::fmt::Display) -> Error {
    Error::MachineIdUnavailable {
        detail: detail.to_string(),
    }
}

fn non_empty(id: Option<String>, source: &str) -> Result<String, Error> {
    id.filter(|id| !id.is_empty())
        .ok_or_else(|| unavailable(format!("no machine id in {source}")))
}

#[cfg(target_os = "linux")]
fn machine_id() -> Result<String, Error> {
    let text = std::fs::read_to_string("/etc/machine-id")
        .or_else(|_| std::fs::read_to_string("/var/lib/dbus/machine-id"))
        .map_err(unavailable)?;
    non_empty(Some(text.trim().to_string()), "/etc/machine-id")
}

#[cfg(target_os = "macos")]
fn machine_id() -> Result<String, Error> {
    let output = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .map_err(unavailable)?;
    non_empty(
        parse_ioreg_platform_uuid(&String::from_utf8_lossy(&output.stdout)),
        "ioreg",
    )
}

#[cfg(target_os = "windows")]
fn machine_id() -> Result<String, Error> {
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    // /reg:64 reads the 64-bit view; a 32-bit process would otherwise be
    // redirected to WOW6432Node, which has no MachineGuid.
    let output = std::process::Command::new(format!(r"{system_root}\System32\reg.exe"))
        .args([
            "query",
            r"HKLM\SOFTWARE\Microsoft\Cryptography",
            "/v",
            "MachineGuid",
            "/reg:64",
        ])
        .output()
        .map_err(unavailable)?;
    non_empty(
        parse_reg_machine_guid(&String::from_utf8_lossy(&output.stdout)),
        "the registry",
    )
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn machine_id() -> Result<String, Error> {
    non_empty(None, std::env::consts::OS)
}

#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
fn parse_ioreg_platform_uuid(output: &str) -> Option<String> {
    let line = output.lines().find(|l| l.contains("\"IOPlatformUUID\""))?;
    let value = line.split('=').nth(1)?.trim().trim_matches('"');
    Some(value.to_string())
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
fn parse_reg_machine_guid(output: &str) -> Option<String> {
    let line = output
        .lines()
        .find(|l| l.trim_start().starts_with("MachineGuid"))?;
    let mut parts = line.split_whitespace();
    parts.find(|p| *p == "REG_SZ")?;
    parts.next().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_sha256_of_machine_and_application() {
        assert_eq!(
            fingerprint_for("machine", "app"),
            "sha256:52fbc22e222b3eb7a70139d6a48e973816bf4d20fbeb08cc685ebd5746d5b42d"
        );
    }

    #[test]
    fn reads_the_platform_uuid_from_ioreg() {
        let output = r#"+-o J316sAP  <class IOPlatformExpertDevice, id 0x100000256>
    {
      "IOPlatformSerialNumber" = "C02XYZ"
      "IOPlatformUUID" = "9A1B2C3D-0000-1111-2222-333344445555"
    }"#;
        assert_eq!(
            parse_ioreg_platform_uuid(output).as_deref(),
            Some("9A1B2C3D-0000-1111-2222-333344445555")
        );
    }

    #[test]
    fn reads_machine_guid_from_reg_query() {
        let output = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    6f1c2b9e-1111-4222-8333-944445555666\r\n\r\n";
        assert_eq!(
            parse_reg_machine_guid(output).as_deref(),
            Some("6f1c2b9e-1111-4222-8333-944445555666")
        );
    }

    #[test]
    fn this_machine_has_a_fingerprint() {
        let fp = machine_fingerprint("app").unwrap();
        assert_eq!(fp.len(), 71);
        assert_eq!(fp, machine_fingerprint("app").unwrap());
    }
}
