//! Touch ID (docs/security.md, Passhold for desktop): a P-256 key made in
//! the Secure Enclave for one vault, which only a finger lets use
//! (`kSecAccessControlBiometryCurrentSet`: never the Mac's password in its
//! place, and gone when a finger is added or removed), seals 32 random bytes
//! (`SecKeyCreateEncryptedData`, ECIES with AES-GCM). Those bytes go to the
//! worker, which opens the device's copy of the data key with them
//! (`vault/device.ts`); this keeps nothing.
//!
//! The key is not kept in the keychain: the Secure Enclave hands back its own
//! wrapped form of it (its token object, what CryptoKit calls a key's
//! `dataRepresentation`), which only this Mac's Secure Enclave can use, and
//! only with the access control it was made with. That form and the sealed
//! bytes sit in the vault's file beside the password's wrap. So no keychain
//! entitlement or provisioning profile is needed, and the key goes when the
//! file goes. It is read back through `kSecAttrTokenOID`, the attribute
//! CryptoKit reads it by, which the public headers do not name: if a macOS
//! ever stops taking it, the copy no longer opens, and the password still does.
//!
//! What the window is told is a short word, never a sentence: the window says
//! it in its own words (src/words.ts). Elsewhere there is no Touch ID, and
//! these say so.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;

/// What turning Touch ID on hands the worker: the key's wrapped form and the sealed bytes, to keep in the
/// vault's file, and the 32 bytes themselves, to seal the data key's copy under. The bytes are on disk only sealed.
#[derive(Serialize)]
pub struct Made {
    key: String,
    sealed: String,
    secret: String,
}

/// The few words the worker hears, and the window says in its own (src/words.ts).
#[allow(dead_code)]
mod said {
    /// Its owner cancelled, or the system did.
    pub const CANCELLED: &str = "touch:cancelled";
    /// The finger was not one it knows, or nobody could be asked.
    pub const REFUSED: &str = "touch:refused";
    /// Too many tries: the Mac's own password first.
    pub const LOCKED: &str = "touch:locked";
    /// No finger is enrolled.
    pub const NO_FINGER: &str = "touch:noFinger";
    /// No Touch ID or Secure Enclave here, or the reader is away (a closed lid).
    pub const UNAVAILABLE: &str = "touch:unavailable";
    /// The key no longer opens: a finger was added or removed, or the file came from another Mac.
    pub const GONE: &str = "touch:gone";
    /// Anything else, with what the system said.
    pub const FAILED: &str = "touch:failed";
}

/// What a question shows in Touch ID's own dialog ("Passhold is trying to …"): a line of plain text.
fn reason(text: &str) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 160 || text.chars().any(char::is_control) {
        return Err(format!("{}: not a reason", said::FAILED));
    }
    Ok(text.to_string())
}

#[tauri::command]
pub async fn touch_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(mac::available).await.unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// A Secure Enclave key for a vault, the 32 bytes sealed to it, and the finger asked once to open them
/// again: a Touch ID that cannot open what it sealed is never kept.
#[tauri::command]
pub async fn touch_make(reason: String) -> Result<Made, String> {
    let reason = self::reason(&reason)?;
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || mac::make(&reason)).await.map_err(|error| format!("{}: {error}", said::FAILED))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = reason;
        Err(said::UNAVAILABLE.into())
    }
}

/// The 32 bytes, after a finger.
/// The checks' own build may hand back 32 bytes no Secure Enclave opened (`probe_touch_forge`), as a program
/// that answered for Touch ID would: the worker must find they open nothing. Never in a build for anyone.
#[cfg(feature = "probe")]
pub static FORGE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub async fn touch_open(key: String, sealed: String, reason: String) -> Result<String, String> {
    let reason = self::reason(&reason)?;
    #[cfg(feature = "probe")]
    if FORGE.load(std::sync::atomic::Ordering::SeqCst) {
        // Any 32 bytes but the ones sealed: what a program answering for Touch ID would have to guess.
        return Ok(STANDARD.encode([0x5a_u8; 32]));
    }
    let key = STANDARD.decode(key).map_err(|_| said::GONE.to_string())?;
    let sealed = STANDARD.decode(sealed).map_err(|_| said::GONE.to_string())?;
    // A token object is a few hundred bytes, and the seal 65 + 32 + 16: anything far off is no Touch ID copy.
    if key.is_empty() || key.len() > 4096 || sealed.len() != 113 {
        return Err(said::GONE.into());
    }
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || mac::open(&key, &sealed, &reason)).await.map_err(|error| format!("{}: {error}", said::FAILED))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (key, sealed, reason);
        Err(said::UNAVAILABLE.into())
    }
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::{said, Made};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::error::{CFError, CFErrorRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::msg_send;
    use objc2_foundation::NSString;
    use std::ffi::c_void;
    use zeroize::Zeroizing;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecAttrKeyType: CFStringRef;
        static kSecAttrKeyTypeECSECPrimeRandom: CFStringRef;
        static kSecAttrKeySizeInBits: CFStringRef;
        static kSecAttrKeyClass: CFStringRef;
        static kSecAttrKeyClassPrivate: CFStringRef;
        static kSecAttrTokenID: CFStringRef;
        static kSecAttrTokenIDSecureEnclave: CFStringRef;
        static kSecPrivateKeyAttrs: CFStringRef;
        static kSecAttrIsPermanent: CFStringRef;
        static kSecAttrAccessControl: CFStringRef;
        static kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly: CFStringRef;
        static kSecUseAuthenticationContext: CFStringRef;
        static kSecKeyAlgorithmECIESEncryptionCofactorVariableIVX963SHA256AESGCM: CFStringRef;
        static kSecRandomDefault: *const c_void;
        fn SecAccessControlCreateWithFlags(allocator: *const c_void, protection: CFTypeRef, flags: usize, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCreateRandomKey(parameters: CFTypeRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCreateWithData(data: CFTypeRef, attributes: CFTypeRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCopyAttributes(key: CFTypeRef) -> CFTypeRef;
        fn SecKeyCopyPublicKey(key: CFTypeRef) -> CFTypeRef;
        fn SecKeyCreateEncryptedData(key: CFTypeRef, algorithm: CFStringRef, plaintext: CFTypeRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCreateDecryptedData(key: CFTypeRef, algorithm: CFStringRef, ciphertext: CFTypeRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecRandomCopyBytes(random: *const c_void, count: usize, bytes: *mut u8) -> i32;
    }
    #[link(name = "LocalAuthentication", kind = "framework")]
    extern "C" {}

    /// `kSecAccessControlPrivateKeyUsage`: the key is used inside the Secure Enclave, never read out.
    const PRIVATE_KEY_USAGE: usize = 1 << 30;
    /// `kSecAccessControlBiometryCurrentSet`: a finger enrolled now, and the key ends when the set changes.
    const BIOMETRY_CURRENT_SET: usize = 1 << 3;
    /// `LAPolicyDeviceOwnerAuthenticationWithBiometrics`: a finger, never the Mac's password.
    const BIOMETRICS: isize = 1;
    /// The key's wrapped form among its attributes (`kSecAttrTokenOID`, which CryptoKit reads it by).
    const TOKEN_OBJECT: &str = "toid";
    const SECRET_LENGTH: usize = 32;

    fn cf(key: CFStringRef) -> CFString {
        // SAFETY: Security's own constants, alive as long as the framework is.
        unsafe { CFString::wrap_under_get_rule(key) }
    }

    /// The system's error, as one of the window's words.
    fn word(error: CFErrorRef) -> String {
        if error.is_null() {
            return said::FAILED.into();
        }
        // SAFETY: an error the call made for us to release.
        let error = unsafe { CFError::wrap_under_create_rule(error) };
        let domain = error.domain().to_string();
        let code = error.code();
        if domain == "com.apple.LocalAuthentication" {
            return match code {
                -2 | -4 | -9 => said::CANCELLED.into(),
                -1 | -1004 => said::REFUSED.into(),
                -8 => said::LOCKED.into(),
                -7 => said::NO_FINGER.into(),
                -6 => said::UNAVAILABLE.into(),
                _ => format!("{}: {domain} {code}", said::FAILED),
            };
        }
        match code {
            // errSecUserCanceled
            -128 => said::CANCELLED.into(),
            // errSecAuthFailed, errSecItemNotFound, errSecParam on a key the Enclave no longer knows, or a seal it did not make
            -25293 | -25300 | -50 => said::GONE.into(),
            // errSecInteractionNotAllowed
            -25308 => said::REFUSED.into(),
            // errSecNotAvailable, errSecUnimplemented: no Secure Enclave here
            -25291 | -4 => said::UNAVAILABLE.into(),
            _ => format!("{}: {domain} {code}", said::FAILED),
        }
    }

    /// A context for one question: what Touch ID's dialog says, and whether it may be shown at all.
    struct Context(Retained<AnyObject>);

    impl Context {
        fn new(reason: &str, interactive: bool) -> Result<Self, String> {
            let class = AnyClass::get(c"LAContext").ok_or_else(|| said::UNAVAILABLE.to_string())?;
            // SAFETY: LAContext's own initialiser and setters, on the thread that uses it.
            unsafe {
                let context: Retained<AnyObject> = msg_send![class, new];
                let text = NSString::from_str(reason);
                let _: () = msg_send![&*context, setLocalizedReason: &*text];
                if !interactive {
                    let _: () = msg_send![&*context, setInteractionNotAllowed: Bool::YES];
                }
                Ok(Context(context))
            }
        }

        fn can_use_a_finger(&self) -> bool {
            // SAFETY: as above; no error object is asked for.
            unsafe {
                let can: Bool = msg_send![&*self.0, canEvaluatePolicy: BIOMETRICS, error: std::ptr::null_mut::<*mut AnyObject>()];
                can.as_bool()
            }
        }

        fn as_cf(&self) -> CFType {
            // SAFETY: an Objective-C object is a CFType; the get rule retains it for the dictionary's life.
            unsafe { CFType::wrap_under_get_rule(Retained::as_ptr(&self.0) as CFTypeRef) }
        }
    }

    impl Drop for Context {
        fn drop(&mut self) {
            // Nothing it allowed outlives the question it was made for.
            // SAFETY: LAContext's own method.
            unsafe {
                let _: () = msg_send![&*self.0, invalidate];
            }
        }
    }

    /// Whether a finger can be asked for here: a reader, a finger enrolled, the lid open.
    pub fn available() -> bool {
        Context::new("unlock Passhold", true).map(|context| context.can_use_a_finger()).unwrap_or(false)
    }

    /// The access control every key is made with: a finger of the set enrolled now, the key used inside the
    /// Secure Enclave alone, and only while the Mac has a password. The checks' own build may make one that asks
    /// for no finger (`PASSHOLD_PROBE_TOUCH=stand-in`), since no runner has one to give: never a build for anyone.
    fn flags() -> usize {
        #[cfg(feature = "probe")]
        if std::env::var("PASSHOLD_PROBE_TOUCH").as_deref() == Ok("stand-in") {
            return PRIVATE_KEY_USAGE;
        }
        PRIVATE_KEY_USAGE | BIOMETRY_CURRENT_SET
    }

    /// A new key in the Secure Enclave, kept nowhere: its wrapped form and its public half.
    fn new_key(flags: usize) -> Result<(CFData, CFType), String> {
        let mut error: CFErrorRef = std::ptr::null_mut();
        // SAFETY: every object made here is owned by a wrapper that releases it.
        unsafe {
            let access = SecAccessControlCreateWithFlags(std::ptr::null(), kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly.cast(), flags, &mut error);
            if access.is_null() {
                return Err(word(error));
            }
            let access = CFType::wrap_under_create_rule(access);
            let private = CFDictionary::<CFString, CFType>::from_CFType_pairs(&[(cf(kSecAttrIsPermanent), CFBoolean::false_value().as_CFType()), (cf(kSecAttrAccessControl), access)]);
            let asked = CFDictionary::<CFString, CFType>::from_CFType_pairs(&[
                (cf(kSecAttrKeyType), cf(kSecAttrKeyTypeECSECPrimeRandom).as_CFType()),
                (cf(kSecAttrKeySizeInBits), CFNumber::from(256i32).as_CFType()),
                (cf(kSecAttrTokenID), cf(kSecAttrTokenIDSecureEnclave).as_CFType()),
                (cf(kSecPrivateKeyAttrs), private.as_CFType()),
            ]);
            let key = SecKeyCreateRandomKey(asked.as_concrete_TypeRef().cast(), &mut error);
            if key.is_null() {
                return Err(word(error));
            }
            let key = CFType::wrap_under_create_rule(key);
            let attributes = CFDictionary::<CFString, CFType>::wrap_under_create_rule(SecKeyCopyAttributes(key.as_CFTypeRef()).cast());
            let wrapped = attributes.find(CFString::new(TOKEN_OBJECT)).and_then(|value| value.downcast::<CFData>()).ok_or_else(|| format!("{}: the Secure Enclave gave no key to keep", said::FAILED))?;
            let public = SecKeyCopyPublicKey(key.as_CFTypeRef());
            if public.is_null() {
                return Err(format!("{}: no public key", said::FAILED));
            }
            Ok((wrapped, CFType::wrap_under_create_rule(public)))
        }
    }

    /// The key again, from its wrapped form, bound to one question's context.
    fn key_from(wrapped: &[u8], context: &Context) -> Result<CFType, String> {
        let data = CFData::from_buffer(wrapped);
        let mut error: CFErrorRef = std::ptr::null_mut();
        // SAFETY: Security's own constants; the attributes live through the call; the key it makes is released by its wrapper.
        unsafe {
            let attributes = CFDictionary::<CFString, CFType>::from_CFType_pairs(&[
                (cf(kSecAttrTokenID), cf(kSecAttrTokenIDSecureEnclave).as_CFType()),
                (cf(kSecAttrKeyType), cf(kSecAttrKeyTypeECSECPrimeRandom).as_CFType()),
                (cf(kSecAttrKeyClass), cf(kSecAttrKeyClassPrivate).as_CFType()),
                // Without it, the Secure Enclave would make a new key, not find this one.
                (CFString::new(TOKEN_OBJECT), data.as_CFType()),
                (cf(kSecUseAuthenticationContext), context.as_cf()),
            ]);
            let key = SecKeyCreateWithData(data.as_concrete_TypeRef().cast(), attributes.as_concrete_TypeRef().cast(), &mut error);
            if key.is_null() {
                return Err(word(error));
            }
            Ok(CFType::wrap_under_create_rule(key))
        }
    }

    fn seal(public: &CFType, secret: &[u8]) -> Result<Vec<u8>, String> {
        let plain = CFData::from_buffer(secret);
        let mut error: CFErrorRef = std::ptr::null_mut();
        // SAFETY: as above.
        unsafe {
            let sealed = SecKeyCreateEncryptedData(public.as_CFTypeRef(), kSecKeyAlgorithmECIESEncryptionCofactorVariableIVX963SHA256AESGCM, plain.as_concrete_TypeRef().cast(), &mut error);
            if sealed.is_null() {
                return Err(word(error));
            }
            Ok(CFData::wrap_under_create_rule(sealed.cast()).bytes().to_vec())
        }
    }

    /// The 32 bytes the key sealed: only after a finger, unless `interactive` is false, when nothing may be shown.
    pub fn unseal(wrapped: &[u8], sealed: &[u8], reason: &str, interactive: bool) -> Result<Zeroizing<Vec<u8>>, String> {
        let context = Context::new(reason, interactive)?;
        let key = key_from(wrapped, &context)?;
        let data = CFData::from_buffer(sealed);
        let mut error: CFErrorRef = std::ptr::null_mut();
        // SAFETY: as above.
        unsafe {
            let opened = SecKeyCreateDecryptedData(key.as_CFTypeRef(), kSecKeyAlgorithmECIESEncryptionCofactorVariableIVX963SHA256AESGCM, data.as_concrete_TypeRef().cast(), &mut error);
            if opened.is_null() {
                return Err(word(error));
            }
            let opened = CFData::wrap_under_create_rule(opened.cast());
            let secret = Zeroizing::new(opened.bytes().to_vec());
            if secret.len() != SECRET_LENGTH {
                return Err(said::GONE.into());
            }
            Ok(secret)
        }
    }

    pub fn open(wrapped: &[u8], sealed: &[u8], reason: &str) -> Result<String, String> {
        let secret = unseal(wrapped, sealed, reason, true)?;
        Ok(STANDARD.encode(&secret[..]))
    }

    fn random() -> Result<Zeroizing<Vec<u8>>, String> {
        let mut bytes = Zeroizing::new(vec![0u8; SECRET_LENGTH]);
        // SAFETY: the buffer is the length given.
        if unsafe { SecRandomCopyBytes(kSecRandomDefault, SECRET_LENGTH, bytes.as_mut_ptr()) } != 0 {
            return Err(format!("{}: no random bytes", said::FAILED));
        }
        Ok(bytes)
    }

    pub fn make(reason: &str) -> Result<Made, String> {
        let (wrapped, public) = new_key(flags())?;
        let secret = random()?;
        let sealed = seal(&public, &secret)?;
        // The finger, once: a key that cannot open what it sealed is never kept.
        let opened = unseal(wrapped.bytes(), &sealed, reason, true)?;
        if opened[..] != secret[..] {
            return Err(said::GONE.into());
        }
        Ok(Made { key: STANDARD.encode(wrapped.bytes()), sealed: STANDARD.encode(&sealed), secret: STANDARD.encode(&secret[..]) })
    }

    /// For the checks (src/probe.rs): a key made as every key is, with a finger asked for, opened where no
    /// question may be shown. What the Secure Enclave says then is what a program that cannot give a finger gets.
    #[cfg(feature = "probe")]
    pub fn without_a_finger() -> Result<String, String> {
        let (wrapped, public) = new_key(PRIVATE_KEY_USAGE | BIOMETRY_CURRENT_SET)?;
        let secret = random()?;
        let sealed = seal(&public, &secret)?;
        match unseal(wrapped.bytes(), &sealed, "unlock Passhold", false) {
            Ok(_) => Ok("opened".into()),
            Err(word) => Ok(word),
        }
    }
}
