//! `{ ok, data } | { ok: false, error }` envelopes shared with the frontend.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A typed-first adapter for IPC payloads. Invalid shapes are retained as JSON
/// so command validators can return ROSI's normal error envelope instead of
/// letting Tauri reject the invocation during argument extraction.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum FalliblePayload<T> {
    Typed(T),
    Invalid(Value),
}

impl<T> FalliblePayload<T> {
    /// The typed value, or the error a malformed shape maps to. Commands pass
    /// the message their `Value` validator used for that shape.
    pub fn into_typed(self, code: &'static str, message: &str) -> Result<T, IpcError> {
        match self {
            Self::Typed(value) => Ok(value),
            Self::Invalid(_) => Err(IpcError::new(code, message)),
        }
    }

    /// The value, if it had the expected type.
    pub fn typed(&self) -> Option<&T> {
        match self {
            Self::Typed(value) => Some(value),
            Self::Invalid(_) => None,
        }
    }

    /// The typed value, or the raw JSON that did not match the type, for a
    /// validator that words its own message per shape.
    pub fn into_result(self) -> Result<T, Value> {
        match self {
            Self::Typed(value) => Ok(value),
            Self::Invalid(raw) => Err(raw),
        }
    }
}

/// One field of loosely typed JSON: `None` when absent or `null`, `Invalid`
/// for a value of another type.
pub type Field<T> = Option<FalliblePayload<T>>;

/// Deserializes a field that must be present to be typed. A missing key is
/// `None`; `null` and any other wrong type are `Invalid`, so a settings patch
/// refuses them field by field instead of treating them as absent.
pub fn present_payload<'de, D, T>(deserializer: D) -> Result<Option<FalliblePayload<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    FalliblePayload::<T>::deserialize(deserializer).map(Some)
}

/// Accepts only a JSON object for the inner struct. Without this, serde builds
/// a struct with all-default fields from `[]`, which the old `Value` path
/// refused as a non-object.
#[derive(Clone, Debug)]
pub struct JsonObject<T>(pub T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for JsonObject<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(std::marker::PhantomData<T>);

        impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for ObjectVisitor<T> {
            type Value = JsonObject<T>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a JSON object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                map: A,
            ) -> Result<Self::Value, A::Error> {
                T::deserialize(serde::de::value::MapAccessDeserializer::new(map)).map(JsonObject)
            }
        }

        deserializer.deserialize_map(ObjectVisitor(std::marker::PhantomData))
    }
}

/// A download request before validation, from a command payload or a stored
/// row. Each field is typed on its own, so `validate_download_request` can word
/// each refusal. It also reads the legacy `profileEnabled` flag that stored
/// rows may carry.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawDownloadRequest {
    pub url: Field<String>,
    pub output_path: Field<String>,
    pub ffmpeg_path: Field<String>,
    pub convert_enabled: Field<bool>,
    pub convert_format: Field<String>,
    pub keep_original: Field<bool>,
    pub video_format: Field<String>,
    pub audio_format: Field<String>,
    pub playlist: Field<JsonObject<RawPlaylist>>,
    pub profile: Field<String>,
    pub profile_enabled: Field<bool>,
    pub preset_id: Field<String>,
    pub preset_name: Field<String>,
    pub best_quality: Field<bool>,
    pub advanced_options: Field<bool>,
    pub audio_only: Field<bool>,
    pub audio_output_format: Field<String>,
    pub hook_browser: Field<bool>,
    pub browser_choice: Field<String>,
    pub gpu_acceleration: Field<bool>,
    pub gpu_type: Field<String>,
    pub write_subtitles: Field<bool>,
    pub subtitle_langs: Field<String>,
    pub embed_thumbnail: Field<bool>,
    pub embed_metadata: Field<bool>,
    pub sponsorblock_remove: Field<bool>,
}

impl RawDownloadRequest {
    /// Only an object is a request.
    pub fn from_json(value: Value) -> Result<Self, IpcError> {
        serde_json::from_value::<JsonObject<Self>>(value)
            .map(|object| object.0)
            .map_err(|_| IpcError::new(VALIDATION_ERROR, "Download payload must be an object."))
    }
}

/// A playlist choice before validation. Bounds stay `f64` so a fraction or an
/// oversized number gets the range message.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct RawPlaylist {
    pub mode: Field<String>,
    pub start: Field<f64>,
    pub end: Field<f64>,
}

impl From<crate::types::PlaylistSelection> for RawPlaylist {
    fn from(playlist: crate::types::PlaylistSelection) -> Self {
        let bound = |value: Option<u32>| value.map(|v| FalliblePayload::Typed(f64::from(v)));
        Self {
            mode: Some(FalliblePayload::Typed(playlist.mode)),
            start: bound(playlist.start),
            end: bound(playlist.end),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct IpcError {
    #[cfg_attr(
        test,
        ts(
            type = "\"VALIDATION_ERROR\" | \"INVALID_URL\" | \"INVALID_PATH\" | \"NOT_AVAILABLE\" | \"INTERNAL_ERROR\" | \"NEWER_VERSION\""
        )
    )]
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

pub const VALIDATION_ERROR: &str = "VALIDATION_ERROR";
pub const INVALID_URL: &str = "INVALID_URL";
pub const INVALID_PATH: &str = "INVALID_PATH";
pub const NOT_AVAILABLE: &str = "NOT_AVAILABLE";
pub const INTERNAL_ERROR: &str = "INTERNAL_ERROR";
/// The file belongs to a newer ROSI version and is intentionally preserved.
pub const NEWER_VERSION: &str = "NEWER_VERSION";

impl IpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct IpcResult<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<IpcError>,
}

impl<T: Serialize> IpcResult<T> {
    /// The data or the error, for Rust callers of a command body.
    pub fn into_result(self) -> Result<T, IpcError> {
        match (self.data, self.error) {
            (Some(data), _) => Ok(data),
            (None, error) => Err(error
                .unwrap_or_else(|| IpcError::new(INTERNAL_ERROR, "The request had no result."))),
        }
    }
}

pub fn ok<T: Serialize>(data: T) -> IpcResult<T> {
    IpcResult {
        ok: true,
        data: Some(data),
        error: None,
    }
}

pub fn err<T: Serialize>(code: &'static str, message: impl Into<String>) -> IpcResult<T> {
    from_error(IpcError::new(code, message))
}

pub fn from_error<T: Serialize>(error: IpcError) -> IpcResult<T> {
    IpcResult {
        ok: false,
        data: None,
        error: Some(error),
    }
}

impl<T: Serialize> From<Result<T, IpcError>> for IpcResult<T> {
    fn from(value: Result<T, IpcError>) -> Self {
        match value {
            Ok(data) => ok(data),
            Err(error) => from_error(error),
        }
    }
}
