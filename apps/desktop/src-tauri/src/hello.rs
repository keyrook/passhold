//! Windows Hello (docs/security.md, Passhold for desktop): a key Windows
//! Hello makes for one vault, which signs that vault's challenge after its
//! owner's face, finger or Windows Hello PIN. The signature goes back to the
//! worker, which turns it into the key that opens its copy of the data key
//! (`helloSecret`, packages/core/src/vault/hello.ts); this keeps nothing.
//!
//! Elsewhere there is no Windows Hello, and these say so.

use base64::{engine::general_purpose::STANDARD, Engine};

/// The key's name, one per vault: what the vault's id is made of and nothing else.
fn credential(name: &str) -> Result<String, String> {
    if name.is_empty() || name.len() > 64 || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        return Err("Not a vault's name.".into());
    }
    Ok(format!("Passhold {name}"))
}

#[tauri::command]
pub async fn hello_available() -> bool {
    #[cfg(windows)]
    {
        use windows::Security::Credentials::KeyCredentialManager;
        tauri::async_runtime::spawn_blocking(|| KeyCredentialManager::IsSupportedAsync().and_then(|asked| asked.join()).unwrap_or(false)).await.unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// The vault's challenge, signed by its Windows Hello key: made now (`create`), or the one made before.
#[tauri::command]
pub async fn hello_sign(name: String, challenge: String, create: bool) -> Result<String, String> {
    let name = credential(&name)?;
    let challenge = STANDARD.decode(challenge).map_err(|_| "Not a challenge.".to_string())?;
    if challenge.is_empty() || challenge.len() > 1024 {
        return Err("Not a challenge.".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || sign(&name, &challenge, create)).await.map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (name, challenge, create);
        Err("There is no Windows Hello here.".into())
    }
}

#[tauri::command]
pub async fn hello_forget(name: String) -> Result<(), String> {
    let name = credential(&name)?;
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Security::Credentials::KeyCredentialManager;
        tauri::async_runtime::spawn_blocking(move || KeyCredentialManager::DeleteAsync(&HSTRING::from(name)).and_then(|deleting| deleting.join()).map_err(|error| error.message().to_string()))
            .await
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        Ok(())
    }
}

#[cfg(windows)]
fn sign(name: &str, challenge: &[u8], create: bool) -> Result<String, String> {
    use windows::core::{Array, HSTRING};
    use windows::Security::Credentials::{KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus};
    use windows::Security::Cryptography::CryptographicBuffer;

    let said = |error: windows::core::Error| error.message().to_string();
    let name = HSTRING::from(name);
    let found = if create {
        // A key made before for this vault is replaced: the copy it opened is sealed again under the new one.
        KeyCredentialManager::RequestCreateAsync(&name, KeyCredentialCreationOption::ReplaceExisting).and_then(|asked| asked.join()).map_err(said)?
    } else {
        KeyCredentialManager::OpenAsync(&name).and_then(|asked| asked.join()).map_err(said)?
    };
    match found.Status().map_err(said)? {
        KeyCredentialStatus::Success => {}
        KeyCredentialStatus::UserCanceled => return Err("Windows Hello was cancelled.".into()),
        KeyCredentialStatus::NotFound => return Err("Windows Hello is not set up for this vault.".into()),
        _ => return Err("Windows Hello could not be used.".into()),
    }
    let key = found.Credential().map_err(said)?;
    let data = CryptographicBuffer::CreateFromByteArray(challenge).map_err(said)?;
    let signed = key.RequestSignAsync(&data).and_then(|asked| asked.join()).map_err(said)?;
    match signed.Status().map_err(said)? {
        KeyCredentialStatus::Success => {}
        KeyCredentialStatus::UserCanceled => return Err("Windows Hello was cancelled.".into()),
        _ => return Err("Windows Hello did not sign.".into()),
    }
    let mut bytes = Array::<u8>::new();
    CryptographicBuffer::CopyToByteArray(&signed.Result().map_err(said)?, &mut bytes).map_err(said)?;
    Ok(STANDARD.encode(&bytes[..]))
}
