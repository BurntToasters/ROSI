// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
    collections::HashMap,
    ffi::OsString,
    path::{Path, PathBuf},
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use base64::Engine;
use futures_util::StreamExt;
use http::{HeaderName, header::ACCEPT};
use minisign_verify::{PublicKey, Signature};
use percent_encoding::{AsciiSet, CONTROLS};
use reqwest::{
    ClientBuilder, StatusCode,
    header::{HeaderMap, HeaderValue},
};
use semver::Version;
use serde::{Deserialize, Deserializer, Serialize, de::Error as DeError};
#[cfg(windows)]
use std::ffi::OsStr;
use tauri::{
    AppHandle, Resource, Runtime,
    utils::{
        config::BundleType,
        platform::{bundle_type, current_exe},
    },
};
use time::OffsetDateTime;
use url::Url;

use crate::{
    Config,
    error::{Error, Result},
};

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd",
    target_os = "macos"
))]
#[path = "appimage_install.rs"]
mod appimage_install;

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "dragonfly",
          target_os = "freebsd", target_os = "netbsd", target_os = "openbsd"))]
pub use appimage_install::appimage_recovery_matches;

// macOS app extraction uses `BoundedArchiveReader` from this module. Its flate2
// and tar dependencies are unconditional on macOS, so macOS does not need `zip`.
#[cfg(any(
    target_os = "macos",
    all(
        feature = "zip",
        any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd"
        )
    )
))]
#[path = "appimage_archive.rs"]
mod appimage_archive;

const UPDATER_USER_AGENT: &str = concat!(env!("CARGO_PKG_NAME"), "/", env!("CARGO_PKG_VERSION"),);

/// The kind of bundle the running application was installed from.
///
/// Its name is appended to the updater target string (`{os}-{arch}-{bundle_type}`) when looking
/// up the release in the update manifest and replaces the `{{bundle_type}}` variable in the
/// endpoint URLs.
#[derive(Copy, Clone)]
pub enum Installer {
    /// Linux AppImage bundle, named `appimage`.
    AppImage,
    /// Debian package, named `deb`.
    Deb,
    /// RPM package, named `rpm`.
    Rpm,

    /// macOS application bundle, named `app`. Also used for applications distributed as DMG.
    App,

    /// Windows WiX (MSI) installer, named `msi`.
    Msi,
    /// Windows NSIS installer, named `nsis`.
    Nsis,
}

impl Installer {
    fn name(self) -> &'static str {
        match self {
            Self::AppImage => "appimage",
            Self::Deb => "deb",
            Self::Rpm => "rpm",
            Self::App => "app",
            Self::Msi => "msi",
            Self::Nsis => "nsis",
        }
    }
}

/// The update information of a single platform in the update manifest.
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct ReleaseManifestPlatform {
    /// Download URL for the platform
    pub url: Url,
    /// Signature for the platform
    pub signature: String,
}

/// The platform specific data of a [`RemoteRelease`], in either of the two supported shapes.
#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(untagged)]
pub enum RemoteReleaseInner {
    /// Server Format: the endpoint resolved the platform itself and returned a single
    /// download URL and signature.
    Dynamic(ReleaseManifestPlatform),
    /// Static Format: the manifest describes every platform it supports and the updater
    /// picks the entry matching the current target.
    Static {
        /// Update information for each platform, keyed by the updater target string
        /// (e.g. `darwin-aarch64`).
        platforms: HashMap<String, ReleaseManifestPlatform>,
    },
}

/// Information about a release returned by the remote update server.
///
/// This type can have one of two shapes: Server Format (Dynamic Format) and Static Format.
#[derive(Debug, Clone)]
pub struct RemoteRelease {
    /// Version to install.
    pub version: Version,
    /// Release notes.
    pub notes: Option<String>,
    /// Release date.
    pub pub_date: Option<OffsetDateTime>,
    /// Release data.
    pub data: RemoteReleaseInner,
}

impl RemoteRelease {
    /// The release's download URL for the given target.
    pub fn download_url(&self, target: &str) -> Result<&Url> {
        match self.data {
            RemoteReleaseInner::Dynamic(ref platform) => Ok(&platform.url),
            RemoteReleaseInner::Static { ref platforms } => platforms
                .get(target)
                .map_or(Err(Error::TargetNotFound(target.to_string())), |p| {
                    Ok(&p.url)
                }),
        }
    }

    /// The release's signature for the given target.
    pub fn signature(&self, target: &str) -> Result<&String> {
        match self.data {
            RemoteReleaseInner::Dynamic(ref platform) => Ok(&platform.signature),
            RemoteReleaseInner::Static { ref platforms } => platforms
                .get(target)
                .map_or(Err(Error::TargetNotFound(target.to_string())), |platform| {
                    Ok(&platform.signature)
                }),
        }
    }
}

/// Function executed right before the updater is launched. Returning an error aborts the installation,
/// keeping the downloaded update retryable. See [`UpdaterBuilder::on_before_exit`].
pub type OnBeforeExit = Arc<dyn Fn() -> std::result::Result<(), String> + Send + Sync + 'static>;
#[cfg(windows)]
type OnWindowsInstallerLaunched = Arc<dyn Fn() + Send + Sync + 'static>;
/// Function that customizes the `reqwest` client builder used for the updater requests.
/// See [`UpdaterBuilder::configure_client`].
pub type OnBeforeRequest = Arc<dyn Fn(ClientBuilder) -> ClientBuilder + Send + Sync + 'static>;
/// Function that decides whether a remote release must be installed.
///
/// It receives the current application version and the remote release,
/// and returns `true` when the release should be treated as an update.
pub type VersionComparator = Arc<dyn Fn(Version, RemoteRelease) -> bool + Send + Sync>;
fn run_preinstall_flush(
    hook: Option<&OnBeforeExit>,
    install: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if let Some(hook) = hook {
        hook().map_err(Error::BeforeExit)?;
    }
    install()
}

#[cfg(any(windows, test))]
fn finish_windows_installer_launch(
    shell_result: isize,
    cleanup: impl FnOnce(),
    exit: impl FnOnce(),
) -> Result<()> {
    if !crate::install_safety::shell_execute_launch_ok(shell_result) {
        return Err(Error::Io(std::io::Error::other(format!(
            "failed to launch updater installer (ShellExecuteW={shell_result})"
        ))));
    }
    cleanup();
    exit();
    Ok(())
}

const MAX_UPDATE_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;

fn validate_download_content_length(content_length: Option<u64>, limit: u64) -> Result<()> {
    if content_length.is_some_and(|length| length > limit) {
        return Err(Error::Network(format!(
            "update package exceeds the {} byte download limit",
            limit
        )));
    }
    Ok(())
}

fn append_download_chunk(
    buffer: &mut Vec<u8>,
    chunk: &[u8],
    content_length: Option<u64>,
    limit: u64,
) -> Result<()> {
    validate_download_content_length(content_length, limit)?;
    let current = u64::try_from(buffer.len()).map_err(|_| {
        Error::Network("update package size exceeds the supported limit".to_string())
    })?;
    let chunk_size = u64::try_from(chunk.len()).map_err(|_| {
        Error::Network("update package size exceeds the supported limit".to_string())
    })?;
    let next = current.checked_add(chunk_size).ok_or_else(|| {
        Error::Network("update package size exceeds the supported limit".to_string())
    })?;
    if next > limit {
        return Err(Error::Network(format!(
            "update package exceeds the {} byte download limit",
            limit
        )));
    }
    if content_length.is_some_and(|length| next > length) {
        return Err(Error::Network(
            "update response exceeded its Content-Length".to_string(),
        ));
    }
    buffer.extend_from_slice(chunk);
    Ok(())
}

#[cfg(target_os = "macos")]
type MainThreadClosure = Box<dyn FnOnce() + Send + Sync + 'static>;
#[cfg(target_os = "macos")]
type RunOnMainThread = Arc<dyn Fn(MainThreadClosure) -> tauri::Result<()> + Send + Sync + 'static>;

// TODO: Move more fields to this in v3 if we can mark those fields non `pub`
/// Updater context shared between [`UpdaterBuilder`], [`Updater`] and [`Update`]
#[derive(Clone)]
struct UpdaterContext {
    config: Config,
    configure_client: Option<OnBeforeRequest>,
    #[cfg(target_os = "macos")]
    run_on_main_thread: RunOnMainThread,
    /// App name, used for creating named tempfiles
    #[cfg(windows)]
    app_name: String,
    #[cfg_attr(not(target_os = "macos"), allow(unused))]
    bundle_identifier: String,
    #[cfg(windows)]
    installer_args: Vec<OsString>,
    #[cfg(windows)]
    current_exe_args: Vec<OsString>,
    on_before_exit: Option<OnBeforeExit>,
    #[cfg(windows)]
    on_windows_installer_launched: Option<OnWindowsInstallerLaunched>,
    #[cfg(windows)]
    restart_after_install: bool,
}

/// Builder for an [`Updater`] instance.
///
/// Get one from [`crate::UpdaterExt::updater_builder`], which pre-fills it with the plugin
/// configuration, then call [`UpdaterBuilder::build`].
pub struct UpdaterBuilder {
    current_version: Version,
    pub(crate) version_comparator: Option<VersionComparator>,
    executable_path: Option<PathBuf>,
    target: Option<String>,
    endpoints: Option<Vec<Url>>,
    headers: HeaderMap,
    timeout: Option<Duration>,
    proxy: Option<Url>,
    no_proxy: bool,
    context: UpdaterContext,
}

impl UpdaterBuilder {
    pub(crate) fn new<R: Runtime>(app: &AppHandle<R>, config: crate::Config) -> Self {
        #[cfg(target_os = "macos")]
        let run_on_main_thread = {
            let app_ = app.clone();
            Arc::new(move |f| app_.run_on_main_thread(f))
        };
        Self {
            context: UpdaterContext {
                #[cfg(windows)]
                installer_args: config
                    .windows
                    .as_ref()
                    .map(|w| w.installer_args.clone())
                    .unwrap_or_default(),
                config,
                configure_client: None,
                #[cfg(target_os = "macos")]
                run_on_main_thread,
                #[cfg(windows)]
                app_name: app.package_info().name.clone(),
                bundle_identifier: app.config().identifier.clone(),
                #[cfg(windows)]
                current_exe_args: Vec::new(),
                on_before_exit: None,
                #[cfg(windows)]
                on_windows_installer_launched: None,
                #[cfg(windows)]
                restart_after_install: true,
            },
            current_version: app.package_info().version.clone(),
            version_comparator: None,
            executable_path: None,
            target: None,
            endpoints: None,
            headers: Default::default(),
            timeout: None,
            proxy: None,
            no_proxy: false,
        }
    }

    /// Sets the function used to decide whether the remote release must be installed,
    /// replacing the comparator set with [`crate::Builder::default_version_comparator`]
    /// and the behavior of the `allowDowngrades` configuration value.
    ///
    /// When no comparator is set, a release is only installed if its version is greater
    /// than the current application version.
    pub fn version_comparator<F: Fn(Version, RemoteRelease) -> bool + Send + Sync + 'static>(
        mut self,
        f: F,
    ) -> Self {
        self.version_comparator = Some(Arc::new(f));
        self
    }

    /// Sets the target name used when checking for updates.
    ///
    /// It replaces the `{{target}}` variable in the endpoint URLs and is used as the key to look
    /// up the release in the `platforms` object of a static update manifest.
    ///
    /// When it is not set, the updater uses the current operating system name (`linux`, `darwin`
    /// or `windows`) in the endpoint URLs and looks for `{os}-{arch}-{bundle_type}` then
    /// `{os}-{arch}` in the manifest.
    pub fn target(mut self, target: impl Into<String>) -> Self {
        self.target.replace(target.into());
        self
    }

    /// Sets the endpoints to fetch the update manifest from,
    /// overriding the `endpoints` configuration value.
    ///
    /// They are checked in order and the first one that returns a valid release wins.
    ///
    /// # Errors
    ///
    /// Returns [`Error::InsecureTransportProtocol`] on release builds if an endpoint does not use
    /// the `https` protocol and the `dangerousInsecureTransportProtocol` configuration value is
    /// not enabled. On debug builds a warning is printed instead.
    pub fn endpoints(mut self, endpoints: Vec<Url>) -> Result<Self> {
        crate::config::validate_endpoints(
            &endpoints,
            self.context.config.dangerous_insecure_transport_protocol,
        )?;

        self.endpoints.replace(endpoints);
        Ok(self)
    }

    /// Sets the path of the application executable, which is used to determine where the update
    /// must be installed. Defaults to the path of the current executable, or to the AppImage path
    /// when the application runs as an AppImage.
    pub fn executable_path<P: AsRef<Path>>(mut self, p: P) -> Self {
        self.executable_path.replace(p.as_ref().into());
        self
    }

    /// Adds a header to be sent on the update check and download requests.
    ///
    /// # Errors
    ///
    /// Returns an error if the header name or the header value is not valid.
    pub fn header<K, V>(mut self, key: K, value: V) -> Result<Self>
    where
        HeaderName: TryFrom<K>,
        <HeaderName as TryFrom<K>>::Error: Into<http::Error>,
        HeaderValue: TryFrom<V>,
        <HeaderValue as TryFrom<V>>::Error: Into<http::Error>,
    {
        let key: std::result::Result<HeaderName, http::Error> = key.try_into().map_err(Into::into);
        let value: std::result::Result<HeaderValue, http::Error> =
            value.try_into().map_err(Into::into);
        self.headers.insert(key?, value?);

        Ok(self)
    }

    /// Replaces all the headers sent on the update check and download requests with the given map,
    /// discarding the ones previously added with [`Self::header`].
    pub fn headers(mut self, headers: HeaderMap) -> Self {
        self.headers = headers;
        self
    }

    /// Removes all the headers previously set on this builder.
    pub fn clear_headers(mut self) -> Self {
        self.headers.clear();
        self
    }

    /// Sets the timeout of the update check and download requests.
    /// When it is not set, the requests do not time out.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// Sets the proxy used for the update check and download requests.
    /// It is ignored when [`Self::no_proxy`] was called.
    pub fn proxy(mut self, proxy: Url) -> Self {
        self.proxy.replace(proxy);
        self
    }

    /// Clear all proxies. See [`reqwest::ClientBuilder::no_proxy`](https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html#method.no_proxy).
    pub fn no_proxy(mut self) -> Self {
        self.no_proxy = true;
        self
    }

    /// Sets the public key used to verify the update signature,
    /// overriding the `pubkey` value of the plugin configuration.
    pub fn pubkey<S: Into<String>>(mut self, pubkey: S) -> Self {
        self.context.config.pubkey = pubkey.into();
        self
    }

    /// Adds an argument to pass to the Windows installer.
    ///
    /// Note: this applies to both WiX and NSIS installers
    #[cfg_attr(not(windows), allow(unused))]
    pub fn installer_arg<S>(mut self, arg: S) -> Self
    where
        S: Into<OsString>,
    {
        #[cfg(windows)]
        {
            self.context.installer_args.push(arg.into());
        }
        self
    }

    /// Adds multiple arguments to pass to the Windows installer.
    ///
    /// Note: this applies to both WiX and NSIS installers
    #[cfg_attr(not(windows), allow(unused))]
    pub fn installer_args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        #[cfg(windows)]
        {
            self.context
                .installer_args
                .extend(args.into_iter().map(Into::into));
        }
        self
    }

    /// Removes all the additional arguments to pass to the Windows installer.
    ///
    /// Note: this only removes the additional arguments added through
    /// [`Self::installer_arg`], [`crate::Builder::installer_arg`]
    /// and the `plugins > updater > windows > installerArgs` config,
    /// not the ones managed by us (e.g. `/UPDATER` flag passed to the NSIS installer)
    #[cfg_attr(not(windows), allow(unused))]
    pub fn clear_installer_args(mut self) -> Self {
        #[cfg(windows)]
        {
            self.context.installer_args.clear();
        }
        self
    }

    /// Fallible preparation to run before installing an update. Returning an
    /// error aborts installation and keeps the downloaded update retryable.
    pub fn on_before_exit<F: Fn() -> std::result::Result<(), String> + Send + Sync + 'static>(
        mut self,
        f: F,
    ) -> Self {
        self.context.on_before_exit.replace(Arc::new(f));
        self
    }

    /// If the Windows installer should restart the app after installed, default is `true`
    #[cfg_attr(not(windows), allow(unused))]
    pub fn restart_after_install(mut self, restart_after_install: bool) -> Self {
        #[cfg(windows)]
        {
            self.context.restart_after_install = restart_after_install;
        }
        self
    }

    #[cfg_attr(not(windows), allow(unused))]
    pub(crate) fn on_windows_installer_launched<F: Fn() + Send + Sync + 'static>(
        mut self,
        f: F,
    ) -> Self {
        #[cfg(windows)]
        {
            self.context.on_windows_installer_launched = Some(Arc::new(f));
        }
        self
    }

    /// Allows you to modify the `reqwest` client builder before the HTTP request is sent.
    ///
    /// Note that `reqwest` crate may be updated in minor releases of tauri-plugin-updater.
    /// Therefore it's recommended to pin the plugin to at least a minor version when you're using `configure_client`.
    pub fn configure_client<F: Fn(ClientBuilder) -> ClientBuilder + Send + Sync + 'static>(
        mut self,
        f: F,
    ) -> Self {
        self.context.configure_client.replace(Arc::new(f));
        self
    }

    /// Builds the [`Updater`].
    ///
    /// # Errors
    ///
    /// - [`Error::EmptyEndpoints`]: neither [`Self::endpoints`] nor the `endpoints`
    ///   configuration value provided an endpoint to check.
    /// - [`Error::UnsupportedArch`]: the updater does not support the current architecture.
    /// - [`Error::FailedToDetermineExtractPath`]: the install directory could not be resolved
    ///   from the executable path.
    pub fn build(self) -> Result<Updater> {
        let endpoints = self
            .endpoints
            .unwrap_or_else(|| self.context.config.endpoints.clone());

        if endpoints.is_empty() {
            return Err(Error::EmptyEndpoints);
        };

        let arch = updater_arch().ok_or(Error::UnsupportedArch)?;

        let executable_path = self.executable_path.clone().unwrap_or(current_exe()?);
        let executable_name = executable_path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned);

        // Get the extract_path from the provided executable_path
        let extract_path = if cfg!(target_os = "linux") {
            executable_path
        } else {
            extract_path_from_executable(&executable_path)?
        };

        Ok(Updater {
            executable_name,
            current_version: self.current_version,
            version_comparator: self.version_comparator,
            timeout: self.timeout,
            proxy: self.proxy,
            no_proxy: self.no_proxy,
            endpoints,
            arch,
            target: self.target,
            headers: self.headers,
            extract_path,
            context: self.context.clone(),
        })
    }
}

#[cfg(windows)]
impl UpdaterBuilder {
    pub(crate) fn current_exe_args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.context
            .current_exe_args
            .extend(args.into_iter().map(Into::into));
        self
    }
}

/// Checks the configured endpoints for an application update.
///
/// Get one from [`crate::UpdaterExt::updater`] or by calling [`UpdaterBuilder::build`].
pub struct Updater {
    executable_name: Option<String>,
    current_version: Version,
    version_comparator: Option<VersionComparator>,
    timeout: Option<Duration>,
    proxy: Option<Url>,
    no_proxy: bool,
    endpoints: Vec<Url>,
    arch: &'static str,
    // The `{{target}}` variable we replace in the endpoint and serach for in the JSON,
    // this is either the user provided target or the current operating system by default
    target: Option<String>,
    headers: HeaderMap,
    extract_path: PathBuf,
    context: UpdaterContext,
}

impl Updater {
    /// Checks the endpoints for an update, returning the first release that the version
    /// comparator accepts.
    ///
    /// Each endpoint is requested in order, with the `{{current_version}}`, `{{target}}`,
    /// `{{arch}}` and `{{bundle_type}}` variables replaced in its URL, until one of them
    /// answers with a release manifest the updater can parse.
    ///
    /// Resolves to `None` when an endpoint replies with `204 No Content` or when the release it
    /// announced is not considered an update - by default when its version is not greater than the
    /// current application version.
    ///
    /// # Errors
    ///
    /// - [`Error::UnsupportedOs`]: no target was set and the updater does not support the
    ///   current operating system.
    /// - [`Error::ReleaseNotFound`]: no endpoint returned a release manifest.
    /// - The last request or deserialization error when every endpoint failed.
    /// - [`Error::TargetNotFound`] or [`Error::TargetsNotFound`]: the manifest has no entry
    ///   for the current target.
    pub async fn check(&self) -> Result<Option<Update>> {
        // we want JSON only
        let mut headers = self.headers.clone();
        if !headers.contains_key(ACCEPT) {
            headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        }

        // Set SSL certs for linux if they aren't available.
        #[cfg(target_os = "linux")]
        {
            if std::env::var_os("SSL_CERT_FILE").is_none() {
                for candidate in [
                    "/etc/ssl/certs/ca-certificates.crt",
                    "/etc/pki/tls/certs/ca-bundle.crt",
                ] {
                    if std::path::Path::new(candidate).is_file() {
                        // SAFETY: runs before this request reads the environment; no other thread
                        // is spawned by this crate to read or write it.
                        unsafe { std::env::set_var("SSL_CERT_FILE", candidate) };
                        break;
                    }
                }
            }
            if std::env::var_os("SSL_CERT_DIR").is_none() {
                // SAFETY: see above.
                unsafe { std::env::set_var("SSL_CERT_DIR", "/etc/ssl/certs") };
            }
        }
        let target = self.current_target()?;

        let mut remote_release: Option<RemoteRelease> = None;
        let mut raw_json: Option<serde_json::Value> = None;
        let mut last_error: Option<Error> = None;
        for url in &self.endpoints {
            // replace {{current_version}}, {{target}}, {{arch}} and {{bundle_type}} in the provided URL
            // this is useful if we need to query example
            // https://releases.myapp.com/update/{{target}}/{{arch}}/{{current_version}}
            // will be translated into ->
            // https://releases.myapp.com/update/darwin/aarch64/1.0.0
            // The main objective is if the update URL is defined via the Cargo.toml
            // the URL will be generated dynamically
            let version = self.current_version.to_string();
            let version = version.as_bytes();
            const CONTROLS_ADD: &AsciiSet = &CONTROLS.add(b'+');
            let encoded_version = percent_encoding::percent_encode(version, CONTROLS_ADD);
            let encoded_version = encoded_version.to_string();
            let installer = installer_for_bundle_type(bundle_type())
                .map(|i| i.name())
                .unwrap_or("unknown");

            let url: Url = url
                .to_string()
                // url::Url automatically url-encodes the path components
                .replace("%7B%7Bcurrent_version%7D%7D", &encoded_version)
                .replace("%7B%7Btarget%7D%7D", target)
                .replace("%7B%7Barch%7D%7D", self.arch)
                .replace("%7B%7Bbundle_type%7D%7D", installer)
                // but not query parameters
                .replace("{{current_version}}", &encoded_version)
                .replace("{{target}}", target)
                .replace("{{arch}}", self.arch)
                .replace("{{bundle_type}}", installer)
                .parse()?;

            log::debug!("checking for updates {url}");

            #[cfg(feature = "rustls-tls")]
            if rustls::crypto::CryptoProvider::get_default().is_none() {
                // This can only fail if there is already a default provider which we checked for already.
                let _ = rustls::crypto::ring::default_provider().install_default();
            }

            let mut request = ClientBuilder::new().user_agent(UPDATER_USER_AGENT);
            if self.context.config.dangerous_accept_invalid_certs {
                request = request.danger_accept_invalid_certs(true);
            }
            if self.context.config.dangerous_accept_invalid_hostnames {
                request = request.danger_accept_invalid_hostnames(true);
            }
            if let Some(timeout) = self.timeout {
                request = request.timeout(timeout);
            }
            if self.no_proxy {
                log::debug!("disabling proxy");
                request = request.no_proxy();
            } else if let Some(ref proxy) = self.proxy {
                log::debug!("using proxy {proxy}");
                let proxy = reqwest::Proxy::all(proxy.as_str())?;
                request = request.proxy(proxy);
            }

            if let Some(ref configure_client) = self.context.configure_client {
                request = configure_client(request);
            }

            let response = request
                .build()?
                .get(url)
                .headers(headers.clone())
                .send()
                .await;

            match response {
                Ok(res) => {
                    if res.status().is_success() {
                        // no updates found!
                        if StatusCode::NO_CONTENT == res.status() {
                            log::debug!("update endpoint returned 204 No Content");
                            return Ok(None);
                        };

                        let update_response: serde_json::Value = res.json().await?;
                        log::debug!("update response: {update_response:?}");
                        raw_json = Some(update_response.clone());
                        match serde_json::from_value::<RemoteRelease>(update_response)
                            .map_err(Into::into)
                        {
                            Ok(release) => {
                                log::debug!("parsed release response {release:?}");
                                last_error = None;
                                remote_release = Some(release);
                                // we found a release, break the loop
                                break;
                            }
                            Err(err) => {
                                log::error!("failed to deserialize update response: {err}");
                                last_error = Some(err)
                            }
                        }
                    } else {
                        log::error!(
                            "update endpoint did not respond with a successful status code"
                        );
                    }
                }
                Err(err) => {
                    log::error!("failed to check for updates: {err}");
                    last_error = Some(err.into())
                }
            }
        }

        // Last error is cleaned on success.
        // Shouldn't be triggered if we had a successfull call
        if let Some(error) = last_error {
            return Err(error);
        }

        // Extracted remote metadata
        let release = remote_release.ok_or(Error::ReleaseNotFound)?;

        self.update_from_release(release, raw_json.unwrap(), target)
    }

    /// Restores an update from a previously saved [`Update::raw_json`] without making a request.
    ///
    /// Applies the same target selection and version comparator as [`Self::check`]. Runtime
    /// configuration, including the public key and installation path, comes from this updater,
    /// not from the cached metadata. Returns `None` if the release is no longer an update.
    ///
    /// The cached metadata is not authenticated, so the restored update always requires the
    /// package signature to bind the announced version, as if [`Config::require_signed_version`]
    /// was enabled. Otherwise modified metadata could pair a newer version number with an older,
    /// validly signed package. Packages signed without a version (by Tauri CLI releases that
    /// predate `--app-version`) are rejected with [`Error::MissingSignedVersion`].
    ///
    /// [`Update::install`] verifies the bytes it is given, and [`Update::verify`] can be used to
    /// check a cached package before installing it.
    ///
    /// # Errors
    ///
    /// - [`Error::UnsupportedOs`]: no target was set and the updater does not support the
    ///   current operating system.
    /// - A deserialization error when the metadata is not a valid release manifest.
    /// - [`Error::TargetNotFound`] or [`Error::TargetsNotFound`]: the release is an update but
    ///   the manifest has no entry for the current target.
    pub fn restore_update(&self, raw_json: serde_json::Value) -> Result<Option<Update>> {
        let target = self.current_target()?;
        let release = serde_json::from_value(raw_json.clone())?;
        let mut update = self.update_from_release(release, raw_json, target)?;
        if let Some(update) = &mut update {
            update.context.config.require_signed_version = true;
        }
        Ok(update)
    }

    /// The `{{target}}` value: the user provided target or the current operating system.
    fn current_target(&self) -> Result<&str> {
        match &self.target {
            Some(target) => Ok(target),
            None => updater_os().ok_or(Error::UnsupportedOs),
        }
    }

    fn update_from_release(
        &self,
        release: RemoteRelease,
        raw_json: serde_json::Value,
        target: &str,
    ) -> Result<Option<Update>> {
        let should_update = match self.version_comparator.as_ref() {
            Some(comparator) => comparator(self.current_version.clone(), release.clone()),
            None => release.version > self.current_version,
        };

        // a release that is not an update is not an error, even if it has no entry for this target
        if !should_update {
            return Ok(None);
        }

        let installer = installer_for_bundle_type(bundle_type());
        let (download_url, signature) = self.get_urls(&release, &installer)?;

        Ok(Some(Update {
            current_version: self.current_version.to_string(),
            target: target.to_owned(),
            extract_path: self.extract_path.clone(),
            executable_name: self.executable_name.clone(),
            version: release.version.to_string(),
            date: release.pub_date,
            download_url: download_url.clone(),
            signature: signature.to_owned(),
            body: release.notes,
            raw_json,
            timeout: None,
            proxy: self.proxy.clone(),
            no_proxy: self.no_proxy,
            headers: self.headers.clone(),
            context: self.context.clone(),
        }))
    }

    fn get_urls<'a>(
        &self,
        release: &'a RemoteRelease,
        installer: &Option<Installer>,
    ) -> Result<(&'a Url, &'a String)> {
        // Use the user provided target
        if let Some(target) = &self.target {
            return Ok((release.download_url(target)?, release.signature(target)?));
        }

        // Or else we search for [`{os}-{arch}-{installer}`, `{os}-{arch}`] in order
        let os = updater_os().ok_or(Error::UnsupportedOs)?;
        let arch = self.arch;
        let mut targets = Vec::new();
        if let Some(installer) = installer {
            let installer = installer.name();
            targets.push(format!("{os}-{arch}-{installer}"));
        }
        targets.push(format!("{os}-{arch}"));

        for target in &targets {
            log::debug!("Searching for updater target '{target}' in release data");
            if let (Ok(download_url), Ok(signature)) =
                (release.download_url(target), release.signature(target))
            {
                return Ok((download_url, signature));
            };
        }

        Err(Error::TargetsNotFound(targets))
    }
}

/// An update announced by the remote server, returned by [`Updater::check`].
///
/// Use [`Update::download`] followed by [`Update::install`], or [`Update::download_and_install`],
/// to apply it.
#[derive(Clone)]
pub struct Update {
    /// Update description
    pub body: Option<String>,
    /// Version used to check for update
    pub current_version: String,
    /// Version announced
    pub version: String,
    /// Update publish date
    pub date: Option<OffsetDateTime>,
    /// The `{{target}}` variable we replace in the endpoint and search for in the JSON,
    /// this is either the user provided target or the current operating system by default
    pub target: String,
    /// Download URL announced
    pub download_url: Url,
    /// Signature announced
    pub signature: String,
    /// The raw version of server's JSON response. Useful if the response contains additional fields that the updater doesn't handle.
    pub raw_json: serde_json::Value,
    /// Request timeout
    pub timeout: Option<Duration>,
    /// Request proxy
    pub proxy: Option<Url>,
    /// Disable system proxy
    pub no_proxy: bool,
    /// Request headers
    pub headers: HeaderMap,
    /// Extract path
    #[allow(unused)]
    extract_path: PathBuf,
    #[allow(unused)]
    executable_name: Option<String>,
    context: UpdaterContext,
}

impl Resource for Update {}

impl Update {
    /// Downloads the updater package, verifies it then return it as bytes.
    ///
    /// Use [`Update::install`] to install it
    pub async fn download<C: FnMut(usize, Option<u64>), D: FnOnce()>(
        &self,
        mut on_chunk: C,
        on_download_finish: D,
    ) -> Result<Vec<u8>> {
        // not enforced (unlike for the endpoints) as that would break existing releases, but the
        // artifact then travels in plaintext: only its signature protects it
        // TODO(v3): enforce it
        if self.download_url.scheme() != "https"
            && !self.context.config.dangerous_insecure_transport_protocol
        {
            log::warn!(
                "the update download URL {} does not use the `https` protocol",
                self.download_url
            );
        }

        // set our headers
        let mut headers = self.headers.clone();
        if !headers.contains_key(ACCEPT) {
            headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
        }

        let mut request = ClientBuilder::new().user_agent(UPDATER_USER_AGENT);
        if self.context.config.dangerous_accept_invalid_certs {
            request = request.danger_accept_invalid_certs(true);
        }
        if self.context.config.dangerous_accept_invalid_hostnames {
            request = request.danger_accept_invalid_hostnames(true);
        }
        if let Some(timeout) = self.timeout {
            request = request.timeout(timeout);
        }
        if self.no_proxy {
            request = request.no_proxy();
        } else if let Some(ref proxy) = self.proxy {
            let proxy = reqwest::Proxy::all(proxy.as_str())?;
            request = request.proxy(proxy);
        }
        if let Some(ref configure_client) = self.context.configure_client {
            request = configure_client(request);
        }
        let response = request
            .build()?
            .get(self.download_url.clone())
            .headers(headers)
            .send()
            .await?;

        if !response.status().is_success() {
            return Err(Error::Network(format!(
                "Download request failed with status: {}",
                response.status()
            )));
        }

        let content_length: Option<u64> = response
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok());
        validate_download_content_length(content_length, MAX_UPDATE_PACKAGE_BYTES)?;

        let mut buffer = Vec::new();

        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            append_download_chunk(
                &mut buffer,
                chunk.as_ref(),
                content_length,
                MAX_UPDATE_PACKAGE_BYTES,
            )?;
            on_chunk(chunk.len(), content_length);
        }
        on_download_finish();

        self.verify(&buffer)?;

        Ok(buffer)
    }

    /// Verifies package bytes using this update's signature and the configured public key.
    ///
    /// This performs the same checks as [`Self::download`] and [`Self::install`], including
    /// signed-version validation, without making a request or installing anything. Use it to
    /// discard a corrupted or tampered cached package early.
    pub fn verify(&self, bytes: &[u8]) -> Result<()> {
        verify_signature(
            bytes,
            &self.signature,
            &self.context.config.pubkey,
            &self.version,
            self.context.config.require_signed_version,
        )
    }

    /// Installs the updater package downloaded by [`Update::download`] or cached from a previous
    /// download.
    ///
    /// The bytes are verified with [`Self::verify`] first, so a package that does not match this
    /// update's signature is never installed.
    ///
    /// ## Platform-specific:
    ///
    /// - **Windows:** This function exits the app after launching the updater installer successfully
    /// - **macOS / Linux:** You need to relaunch the app to run the newly install version
    pub fn install(&self, bytes: impl AsRef<[u8]>) -> Result<()> {
        let bytes = bytes.as_ref();
        self.verify(bytes)?;
        run_preinstall_flush(self.context.on_before_exit.as_ref(), || self.install_inner(bytes))
    }

    /// Downloads and installs the updater package
    ///
    /// ## Platform-specific:
    ///
    /// - **Windows:** This function exits the app after launching the updater installer successfully
    /// - **macOS / Linux:** You need to relaunch the app to run the newly install version
    pub async fn download_and_install<C: FnMut(usize, Option<u64>), D: FnOnce()>(
        &self,
        on_chunk: C,
        on_download_finish: D,
    ) -> Result<()> {
        let bytes = self.download(on_chunk, on_download_finish).await?;
        self.install(bytes)
    }

    /// Updates are not supported on mobile, where apps are updated through the app stores.
    #[cfg(mobile)]
    fn install_inner(&self, _bytes: &[u8]) -> Result<()> {
        Err(Error::UnsupportedOs)
    }

    /// Whether the Windows installer should restart the app after installed, default is `true`
    #[cfg_attr(not(windows), allow(unused))]
    pub fn restart_after_install(mut self, restart_after_install: bool) -> Self {
        #[cfg(windows)]
        {
            self.context.restart_after_install = restart_after_install;
        }
        self
    }
}

#[cfg(windows)]
enum WindowsUpdaterType {
    Nsis {
        path: PathBuf,
        #[allow(unused)]
        temp: Option<tempfile::TempPath>,
    },
    Msi {
        path: PathBuf,
        #[allow(unused)]
        temp: Option<tempfile::TempPath>,
    },
}

#[cfg(windows)]
impl WindowsUpdaterType {
    fn nsis(path: PathBuf, temp: Option<tempfile::TempPath>) -> Self {
        Self::Nsis { path, temp }
    }

    fn msi(path: PathBuf, temp: Option<tempfile::TempPath>) -> Self {
        Self::Msi {
            path: path.wrap_in_quotes(),
            temp,
        }
    }
}

#[cfg(windows)]
impl Config {
    fn install_mode(&self) -> crate::config::WindowsUpdateInstallMode {
        self.windows
            .as_ref()
            .map(|w| w.install_mode.clone())
            .unwrap_or_default()
    }
}

/// Windows
#[cfg(windows)]
impl Update {
    /// ### Expected structure:
    /// ├── [AppName]_[version]_x64.msi              # Application MSI
    /// ├── [AppName]_[version]_x64-setup.exe        # NSIS installer
    /// ├── [AppName]_[version]_x64.msi.zip          # ZIP generated by tauri-bundler
    /// │   └──[AppName]_[version]_x64.msi           # Application MSI
    /// ├── [AppName]_[version]_x64-setup.exe.zip          # ZIP generated by tauri-bundler
    /// │   └──[AppName]_[version]_x64-setup.exe           # NSIS installer
    /// └── ...
    fn install_inner(&self, bytes: &[u8]) -> Result<()> {
        use windows_sys::{
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOW},
            w,
        };

        let updater_type = self.extract(bytes)?;


        let file = match &updater_type {
            WindowsUpdaterType::Nsis { path, .. } => path.as_os_str().to_os_string(),
            WindowsUpdaterType::Msi { .. } => std::env::var("SYSTEMROOT").as_ref().map_or_else(
                |_| OsString::from("msiexec.exe"),
                |p| OsString::from(format!("{p}\\System32\\msiexec.exe")),
            ),
        };
        let parameters = self.updater_parameters(&updater_type);

        log::debug!("Executing updater {file:?} with parameters: {parameters:?}");

        let file = encode_wide(file);
        let parameters = encode_wide(parameters);

        let launched = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                w!("open"),
                file.as_ptr(),
                parameters.as_ptr(),
                std::ptr::null(),
                SW_SHOW,
            )
        } as isize;
        finish_windows_installer_launch(
            launched,
            || {
                if let Some(cleanup) = &self.context.on_windows_installer_launched {
                    cleanup();
                }
            },
            || std::process::exit(0),
        )
    }

    fn updater_parameters(&self, updater_type: &WindowsUpdaterType) -> OsString {
        let install_mode = self.context.config.install_mode();
        // ROSI: `.get(1..)` instead of `[1..]`, so empty args cannot panic.
        let current_args = self.context.current_exe_args.get(1..).unwrap_or_default();

        match updater_type {
            WindowsUpdaterType::Nsis { .. } => {
                let mut installer_args: Vec<&OsStr> = Vec::new();
                installer_args.extend(install_mode.nsis_args().iter().map(OsStr::new));
                installer_args.push(OsStr::new("/UPDATE"));

                let nsis_current_exe_arg;
                if self.context.restart_after_install {
                    nsis_current_exe_arg = current_args
                        .iter()
                        .map(escape_nsis_current_exe_arg)
                        .collect::<Vec<_>>();

                    installer_args.extend(
                        install_mode
                            .nsis_restart_after_install_args()
                            .iter()
                            .map(OsStr::new),
                    );
                    installer_args.push(OsStr::new("/ARGS"));
                    installer_args.extend(nsis_current_exe_arg.iter().map(OsStr::new));
                }

                installer_args.extend(self.installer_args());

                installer_args.join(OsStr::new(" "))
            }
            WindowsUpdaterType::Msi { path, .. } => {
                let mut installer_args: Vec<&OsStr> = vec![OsStr::new("/i"), path.as_os_str()];
                installer_args.extend(install_mode.msiexec_args().iter().map(OsStr::new));
                installer_args.push(OsStr::new("/promptrestart"));
                installer_args.extend(self.installer_args());

                let msi_current_exe_arg;
                if self.context.restart_after_install {
                    msi_current_exe_arg = format!(
                        "LAUNCHAPPARGS=\"{}\"",
                        current_args
                            .iter()
                            .map(escape_msi_property_arg)
                            .collect::<Vec<_>>()
                            .join(" ")
                    );

                    installer_args.extend(
                        install_mode
                            .msi_restart_after_install_args()
                            .iter()
                            .map(OsStr::new),
                    );
                    installer_args.push(OsStr::new(&msi_current_exe_arg));
                }

                installer_args.join(OsStr::new(" "))
            }
        }
    }

    fn installer_args(
        &self,
    ) -> std::iter::Map<std::slice::Iter<'_, OsString>, fn(&OsString) -> &OsStr> {
        self.context.installer_args.iter().map(OsStr::new)
    }

    fn extract(&self, bytes: &[u8]) -> Result<WindowsUpdaterType> {
        #[cfg(feature = "zip")]
        if infer::archive::is_zip(bytes) {
            return self.extract_zip(bytes);
        }

        self.extract_exe(bytes)
    }

    fn make_temp_dir(&self) -> Result<PathBuf> {
        Ok(tempfile::Builder::new()
            .prefix(&format!(
                "{}-{}-updater-",
                self.context.app_name, self.version
            ))
            .tempdir()?
            .keep())
    }

    #[cfg(feature = "zip")]
    fn extract_zip(&self, bytes: &[u8]) -> Result<WindowsUpdaterType> {
        let temp_dir = self.make_temp_dir()?;

        let archive = std::io::Cursor::new(bytes);
        let mut extractor = zip::ZipArchive::new(archive)?;
        extractor.extract(&temp_dir)?;

        let paths = std::fs::read_dir(&temp_dir)?;
        for path in paths {
            let path = path?.path();
            let ext = path.extension();
            if ext == Some(OsStr::new("exe")) {
                return Ok(WindowsUpdaterType::nsis(path, None));
            } else if ext == Some(OsStr::new("msi")) {
                return Ok(WindowsUpdaterType::msi(path, None));
            }
        }

        Err(crate::Error::BinaryNotFoundInArchive)
    }

    fn extract_exe(&self, bytes: &[u8]) -> Result<WindowsUpdaterType> {
        if infer::app::is_exe(bytes) {
            let (path, temp) = self.write_to_temp(bytes, ".exe")?;
            Ok(WindowsUpdaterType::nsis(path, temp))
        } else if infer::archive::is_msi(bytes) {
            let (path, temp) = self.write_to_temp(bytes, ".msi")?;
            Ok(WindowsUpdaterType::msi(path, temp))
        } else {
            Err(crate::Error::InvalidUpdaterFormat)
        }
    }

    fn write_to_temp(
        &self,
        bytes: &[u8],
        ext: &str,
    ) -> Result<(PathBuf, Option<tempfile::TempPath>)> {
        use std::io::Write;

        let temp_dir = self.make_temp_dir()?;
        let mut temp_file = tempfile::Builder::new()
            .prefix(&format!(
                "{}-{}-installer",
                self.context.app_name, self.version
            ))
            .suffix(ext)
            .rand_bytes(0)
            .tempfile_in(temp_dir)?;
        temp_file.write_all(bytes)?;

        let temp = temp_file.into_temp_path();
        Ok((temp.to_path_buf(), Some(temp)))
    }
}

/// Linux (AppImage, Deb, RPM)
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
impl Update {
    /// ### Expected structure:
    /// ├── [AppName]_[version]_amd64.AppImage.tar.gz    # GZ generated by tauri-bundler
    /// │   └──[AppName]_[version]_amd64.AppImage        # Application AppImage
    /// ├── [AppName]_[version]_amd64.deb                # Debian package
    /// ├── [AppName]_[version]_amd64.rpm                # RPM package
    /// └── ...
    ///
    fn install_inner(&self, bytes: &[u8]) -> Result<()> {
        match installer_for_bundle_type(bundle_type()) {
            Some(Installer::Deb) => self.install_deb(bytes),
            Some(Installer::Rpm) => self.install_rpm(bytes),
            _ => self.install_appimage(bytes),
        }
    }

    fn install_appimage(&self, bytes: &[u8]) -> Result<()> {
        #[cfg(feature = "zip")]
        let payload = if infer::archive::is_gz(bytes) {
            log::debug!("extracting AppImage update archive");
            appimage_archive::extract_appimage_from_archive(bytes, MAX_UPDATE_PACKAGE_BYTES)?
        } else {
            bytes.to_vec()
        };
        #[cfg(not(feature = "zip"))]
        let payload = bytes.to_vec();

        // The new image is staged beside the installed one, so the replacement
        // is one rename. The recovery copy goes beside it too when possible, so
        // it survives ordinary `/tmp` cleanup; a hard link or a copy serves.
        let mut temporary_roots = Vec::new();
        if let Some(parent) = self.extract_path.parent() {
            temporary_roots.push(parent.to_path_buf());
        }
        if let Some(cache_directory) = dirs::cache_dir() {
            temporary_roots.push(cache_directory);
        }
        temporary_roots.push(std::env::temp_dir());
        let backup =
            appimage_install::install_appimage_at(&self.extract_path, &payload, &temporary_roots)?;
        log::info!(
            "installed validated AppImage; previous image is recoverable at {}",
            backup.display()
        );
        Ok(())
    }

    fn install_deb(&self, bytes: &[u8]) -> Result<()> {
        // First verify the bytes are actually a .deb package
        if !infer::archive::is_deb(bytes) {
            log::warn!("update is not a valid deb package");
            return Err(Error::InvalidUpdaterFormat);
        }

        self.try_tmp_locations(bytes, "dpkg", &["-i"], "deb")
    }

    fn install_rpm(&self, bytes: &[u8]) -> Result<()> {
        // First verify the bytes are actually a .rpm package
        if !infer::archive::is_rpm(bytes) {
            return Err(Error::InvalidUpdaterFormat);
        }
        // semver already decided this is newer, but RPM orders prereleases
        // after their release (5.0.0-beta.1 > 5.0.0), so beta -> stable would
        // be refused as a downgrade without --oldpackage.
        self.try_tmp_locations(bytes, "rpm", &["-U", "--oldpackage"], "rpm")
    }

    fn try_tmp_locations(
        &self,
        bytes: &[u8],
        install_cmd: &str,
        install_args: &[&str],
        package_extension: &str,
    ) -> Result<()> {
        // Try different temp directories
        let tmp_dir_locations = [
            Box::new(|| Some(std::env::temp_dir())) as Box<dyn FnOnce() -> Option<PathBuf>>,
            Box::new(dirs::cache_dir),
            Box::new(|| self.extract_path.parent().map(Path::to_path_buf)),
        ];

        // Try writing to multiple temp locations until one succeeds
        for tmp_dir_location in tmp_dir_locations {
            if let Some(path) = tmp_dir_location() {
                let prefix = format!("tauri_{package_extension}_update");
                if let Ok(tmp_dir) = tempfile::Builder::new().prefix(&prefix).tempdir_in(path) {
                    let pkg_path = tmp_dir.path().join(format!("package.{package_extension}"));

                    // Try writing the .deb / .rpm file
                    if std::fs::write(&pkg_path, bytes).is_ok() {
                        // If write succeeds, proceed with installation
                        return self.try_install_with_privileges(
                            &pkg_path,
                            install_cmd,
                            install_args,
                        );
                    }
                    // If write fails, continue to next temp location
                }
                // If write fails, continue to next temp location
            }
        }

        // If we get here, all temp locations failed
        Err(Error::TempDirNotFound)
    }

    fn try_install_with_privileges(
        &self,
        pkg_path: &Path,
        install_cmd: &str,
        install_args: &[&str],
    ) -> Result<()> {
        let installer = crate::install_safety::resolve_trusted_system_helper(install_cmd)
            .map_err(|_| Error::PackageInstallFailed)?;
        let pkexec = crate::install_safety::resolve_trusted_system_helper("pkexec").ok();
        let sudo = crate::install_safety::resolve_trusted_system_helper("sudo").ok();

        // 1. First try using pkexec (graphical sudo prompt)
        if let Some(pkexec) = pkexec.as_ref() {
            let mut command = linux_privileged_command(pkexec);
            command.arg(&installer).args(install_args).arg(pkg_path);
            if let Ok(status) =
                linux_privileged_wait_status(command, std::time::Duration::from_secs(600))
            {
                if status.success() {
                    log::debug!("installed {pkg_path:?} with pkexec");
                    return Ok(());
                }
            }
        }

        // 2. Try zenity or kdialog for a graphical sudo experience
        if let Some(sudo) = sudo.as_ref() {
            if let Ok(password) = self.get_password_graphically() {
                if self.install_with_sudo(sudo, &installer, pkg_path, &password, install_args)? {
                    log::debug!("installed {pkg_path:?} with GUI sudo");
                    return Ok(());
                }
            }

            // 3. Final fallback: terminal sudo
            let mut command = linux_privileged_command(sudo);
            command.arg(&installer).args(install_args).arg(pkg_path);
            let status =
                linux_privileged_wait_status(command, std::time::Duration::from_secs(600))?;

            if status.success() {
                log::debug!("installed {pkg_path:?} with sudo");
                return Ok(());
            }
        }

        Err(Error::PackageInstallFailed)
    }

    fn get_password_graphically(&self) -> Result<String> {
        if let Ok(zenity) = crate::install_safety::resolve_trusted_system_helper("zenity") {
            let zenity_result = linux_privileged_command(&zenity)
                .args([
                    "--password",
                    "--title=Authentication Required",
                    "--text=Enter your password to install the update:",
                ])
                .output();

            if let Ok(output) = zenity_result {
                if output.status.success() {
                    return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
                }
            }
        }

        if let Ok(kdialog) = crate::install_safety::resolve_trusted_system_helper("kdialog") {
            let kdialog_result = linux_privileged_command(&kdialog)
                .args(["--password", "Enter your password to install the update:"])
                .output();

            if let Ok(output) = kdialog_result {
                if output.status.success() {
                    return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
                }
            }
        }

        Err(Error::AuthenticationFailed)
    }

    fn install_with_sudo(
        &self,
        sudo: &Path,
        installer: &Path,
        pkg_path: &Path,
        password: &str,
        install_args: &[&str],
    ) -> Result<bool> {
        use std::io::Write;
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;
        use std::time::Duration;

        let mut command = linux_privileged_command(sudo);
        command
            .arg("-S") // read password from stdin
            .arg(installer)
            .args(install_args)
            .arg(pkg_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Isolate the sudo/dpkg group so a timeout can kill the whole tree.
        command.process_group(0);

        let mut child = command.spawn()?;
        let pid = child.id();

        if let Some(mut stdin) = child.stdin.take() {
            writeln!(stdin, "{password}")?;
        }

        let output = wait_child_output_timeout(child, pid, Duration::from_secs(600))?;
        Ok(output.status.success())
    }
}

#[cfg(target_os = "linux")]
fn linux_privileged_wait_status(
    mut command: std::process::Command,
    timeout: std::time::Duration,
) -> std::io::Result<std::process::ExitStatus> {
    use std::os::unix::process::CommandExt;
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::piped());
    command.process_group(0);
    let child = command.spawn()?;
    let pid = child.id();
    let output = wait_child_output_timeout(child, pid, timeout)?;
    Ok(output.status)
}

#[cfg(target_os = "linux")]
fn linux_privileged_command(program: &Path) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    command.env_clear();
    command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    command.env("LC_ALL", "C");
    command.env("LANG", "C");
    for key in crate::install_safety::LINUX_PRIVILEGED_ENV_ALLOWLIST {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
}

#[cfg(target_os = "linux")]
fn wait_child_output_timeout(
    child: std::process::Child,
    pid: u32,
    timeout: std::time::Duration,
) -> std::io::Result<std::process::Output> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let finished = Arc::new(AtomicBool::new(false));
    let finished_for_killer = finished.clone();
    std::thread::spawn(move || {
        std::thread::sleep(timeout);
        if finished_for_killer.load(Ordering::SeqCst) {
            return;
        }
        let pgid = format!("-{pid}");
        let _ = std::process::Command::new("/bin/kill")
            .args(["-TERM", "--", &pgid])
            .status();
        std::thread::sleep(std::time::Duration::from_secs(2));
        if finished_for_killer.load(Ordering::SeqCst) {
            return;
        }
        let _ = std::process::Command::new("/bin/kill")
            .args(["-KILL", "--", &pgid])
            .status();
    });

    let output = child.wait_with_output();
    finished.store(true, Ordering::SeqCst);
    output
}

/// MacOS
#[cfg(target_os = "macos")]
impl Update {
    /// ### Expected structure:
    /// ├── [AppName]_[version]_x64.app.tar.gz       # GZ generated by tauri-bundler
    /// │   └──[AppName].app                         # Main application
    /// │      └── Contents                          # Application contents...
    /// │          └── ...
    /// └── ...
    fn install_inner(&self, bytes: &[u8]) -> Result<()> {
        crate::install_safety::with_macos_update_install_lock(|| self.install_inner_locked(bytes))
    }

    fn install_inner_locked(&self, bytes: &[u8]) -> Result<()> {
        use crate::install_safety::{
            is_cross_device, macos_app_bundle_complete, macos_app_bundle_identity,
            macos_update_backup_path, move_dir_replacing, swap_dirs_atomically,
            MacosBundleIdentity, MACOS_PRIVILEGED_INSTALL_SCRIPT,
        };

        let app_parent = self
            .extract_path
            .parent()
            .ok_or(Error::FailedToDetermineExtractPath)?;
        let backup_path = macos_update_backup_path(&self.extract_path)
            .ok_or(Error::FailedToDetermineExtractPath)?;

        let expected_identity = MacosBundleIdentity {
            bundle_identifier: self.context.bundle_identifier.clone(),
            executable: self.executable_name.clone().ok_or_else(|| {
                Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "could not determine the installed app executable name",
                ))
            })?,
        };
        if !macos_bundle_matches(&self.extract_path, &expected_identity)
            && !macos_bundle_matches(&backup_path, &expected_identity)
        {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "neither the installed app nor its recovery backup matches the configured app identity",
            )));
        }

        let tmp_extract_dir = match tempfile::Builder::new()
            .prefix(".rosi-updated-app-")
            .tempdir_in(app_parent)
        {
            Ok(dir) => dir,
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                // `/Applications` is not user-writable. Extract in a user temp
                // dir; the privileged swap copies onto the app volume. Restore
                // must never nest `mv` into a partial `$SRC`.
                tempfile::Builder::new()
                    .prefix("tauri_updated_app")
                    .tempdir()?
            }
            Err(err) => return Err(err.into()),
        };

        extract_macos_app_archive(bytes, tmp_extract_dir.path())?;
        let staged_identity = macos_app_bundle_identity(tmp_extract_dir.path());
        if !macos_app_bundle_complete(tmp_extract_dir.path())
            || staged_identity.as_ref() != Some(&expected_identity)
        {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "staged updater bundle is incomplete or has a different app identity",
            )));
        }

        let staged_executable = tmp_extract_dir
            .path()
            .join("Contents/MacOS")
            .join(&expected_identity.executable);
        if !crate::install_safety::macos_bundle_executable_supports_host_arch(&staged_executable) {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "staged updater executable does not support the host architecture",
            )));
        }
        for sidecar in ["rosi-yt-dlp", "rosi-ffmpeg", "rosi-ffprobe"] {
            let sidecar_path = tmp_extract_dir.path().join("Contents/MacOS").join(sidecar);
            if !crate::install_safety::macos_bundle_executable_supports_host_arch(&sidecar_path) {
                return Err(Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "staged updater sidecar {sidecar} does not support the host architecture"
                    ),
                )));
            }
        }

        // Recovery can mutate a protected install tree. Delay it until the
        // downloaded bundle has passed identity and completeness validation,
        // then route only permission failures through the existing admin path.
        let recovery =
            recover_macos_live_bundle(&self.extract_path, &backup_path, &expected_identity)?;

        let unprivileged = if matches!(recovery, MacosRecoveryDisposition::RequiresPrivilegedSwap) {
            // A validated recovery entry can live in a protected install
            // directory. Keep it untouched until the staged bundle is fully
            // validated above, then let the privileged script perform the
            // recovery and replacement as one checked transition.
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "validated app recovery requires a privileged bundle transition",
            ))
        } else {
            swap_macos_app_contents(
                tmp_extract_dir.path(),
                &self.extract_path,
                &backup_path,
                &expected_identity,
                swap_dirs_atomically,
                move_dir_replacing,
            )
        };

        // Only `Contents` moved out of the staging directory, so dropping
        // `tmp_extract_dir` removes what is left of it.
        match unprivileged {
            Ok(()) => {}
            Err(err)
                if err.kind() == std::io::ErrorKind::PermissionDenied || is_cross_device(&err) =>
            {
                log::debug!("app installation needs admin privileges");
                let src = self.extract_path.to_string_lossy().into_owned();
                let new = tmp_extract_dir.path().to_string_lossy().into_owned();
                let backup = backup_path.to_string_lossy().into_owned();
                let bundle_identifier = expected_identity.bundle_identifier.clone();
                let executable = expected_identity.executable.clone();
                let (tx, rx) = std::sync::mpsc::channel();
                let res = (self.context.run_on_main_thread)(Box::new(move || {
                    let mut script = osakit::Script::new_from_source(
                        osakit::Language::AppleScript,
                        MACOS_PRIVILEGED_INSTALL_SCRIPT,
                    );
                    // compile() and execute_function() use different error
                    // types. Stringify both so a compile failure cannot panic
                    // or fail to type-check against the execute Result.
                    let r = script
                        .compile()
                        .map_err(|error| error.to_string())
                        .and_then(|()| {
                            script
                                .execute_function(
                                    "installUpdate",
                                    [
                                        osakit::Value::String(src),
                                        osakit::Value::String(new),
                                        osakit::Value::String(backup),
                                        osakit::Value::String(bundle_identifier),
                                        osakit::Value::String(executable),
                                    ],
                                )
                                .map_err(|error| error.to_string())
                        });
                    // The main-thread callback can be torn down during app
                    // shutdown. Sending best-effort keeps that teardown from
                    // turning an update failure into a process panic.
                    let _ = tx.send(r);
                }));
                if let Err(error) = res {
                    return Err(Error::Io(std::io::Error::other(format!(
                        "Failed to schedule the privileged macOS update: {error}"
                    ))));
                }
                let result = rx.recv().map_err(|_| {
                    Error::Io(std::io::Error::other(
                        "Privileged macOS update callback did not complete",
                    ))
                })?;

                if result.is_err() || !macos_bundle_matches(&self.extract_path, &expected_identity)
                {
                    return Err(Error::Io(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        format!(
                            "Could not confirm atomic app installation. Check the recovery directory at {} before retrying.",
                            backup_path.display()
                        ),
                    )));
                }
                if let Err(error) = remove_macos_bundle_entry(&backup_path) {
                    log::warn!("could not remove validated updater backup: {error}");
                }
            }
            Err(err) => return Err(err.into()),
        }

        // ROSI: absolute path, so a PATH lookup cannot pick another `touch`.
        let _ = std::process::Command::new("/usr/bin/touch")
            .arg(&self.extract_path)
            .status();

        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn macos_bundle_matches(
    path: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
) -> bool {
    crate::install_safety::macos_app_bundle_complete(path)
        && crate::install_safety::macos_app_bundle_identity(path).as_ref() == Some(expected)
}

#[cfg(target_os = "macos")]
fn remove_macos_bundle_entry(path: &Path) -> std::io::Result<()> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        std::fs::remove_file(path)
    } else {
        std::fs::remove_dir_all(path)
    }
}

#[cfg(target_os = "macos")]
fn remove_validated_macos_backup(
    backup: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
) -> std::io::Result<()> {
    if !macos_bundle_matches(backup, expected) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "refusing to retire an incomplete or identity-mismatched updater backup",
        ));
    }
    let parent = backup.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "updater backup has no parent directory",
        )
    })?;
    let retired_dir = tempfile::Builder::new()
        .prefix(".rosi-update-retired-backup-")
        .tempdir_in(parent)?;
    let retired_path = retired_dir.path().join("backup");

    // Move the complete backup atomically before recursive cleanup. A denied
    // rename leaves the recovery entry at its canonical path; a partial
    // recursive deletion cannot damage the live bundle or future recovery.
    std::fs::rename(backup, &retired_path)?;
    if !macos_bundle_matches(&retired_path, expected) {
        let restore = std::fs::rename(&retired_path, backup);
        if let Err(error) = restore {
            let retired_dir_path = retired_dir.keep();
            log::warn!(
                "could not restore updater backup from {}: {error}",
                retired_dir_path.display()
            );
            return Err(error);
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "updater backup identity changed during retirement",
        ));
    }

    if let Err(error) = remove_macos_bundle_entry(&retired_path) {
        if macos_bundle_matches(&retired_path, expected) {
            // No partial deletion occurred. Put the validated recovery entry
            // back so PermissionDenied can be handled by the admin installer.
            if let Err(restore_error) = std::fs::rename(&retired_path, backup) {
                let retired_dir_path = retired_dir.keep();
                log::warn!(
                    "could not restore updater backup from {}: {restore_error}",
                    retired_dir_path.display()
                );
                return Err(restore_error);
            }
            return Err(error);
        }

        // The live bundle is still complete and will become the canonical
        // backup before it is replaced. Preserve any partly retired data for
        // diagnosis instead of letting TempDir drop retry recursive deletion.
        let retired_dir_path = retired_dir.keep();
        log::warn!(
            "updater backup cleanup was incomplete at {}: {error}",
            retired_dir_path.display()
        );
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            return Ok(());
        }
        return Err(error);
    }

    Ok(())
}

/// Swap the installed app's `Contents` for the staged one. The outer `.app`
/// directory stays in place: a Dock item is a file bookmark, which follows the
/// directory's file id, so moving the outer directory to the backup made the
/// Dock keep a second, stale icon after restart. `backup` holds the old
/// `Contents`, so it passes the same identity checks as a whole bundle.
/// Failure modes: e2e/macos-update-dock.failure-modes.md.
/// Prepare the replacement at the recovery path before exchanging Contents.
/// The old copy lands outside temporary storage in that same atomic step.
#[cfg(target_os = "macos")]
fn swap_macos_app_contents(
    staged: &Path,
    live: &Path,
    backup: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
    swap_contents: impl Fn(&Path, &Path) -> std::io::Result<bool>,
    move_contents: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // Recovery has already removed any earlier backup; create_dir refuses to
    // overwrite one that appeared since.
    std::fs::create_dir(backup)?;
    let staged_contents = staged.join("Contents");
    let live_contents = live.join("Contents");
    let backup_contents = backup.join("Contents");
    if let Err(error) = move_contents(&staged_contents, &backup_contents) {
        // The destination did not exist before this operation. No exchange
        // was attempted, so any partial copy is ours to remove.
        let _ = remove_macos_bundle_entry(&backup_contents);
        let _ = std::fs::remove_dir(backup);
        return Err(error);
    }
    if !macos_bundle_matches(backup, expected) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("replacement failed validation at {}", backup.display()),
        ));
    }
    let exchange = || match swap_contents(&backup_contents, &live_contents)? {
        true => Ok(()),
        false => Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "This volume cannot exchange app Contents atomically. Install the update manually.",
        )),
    };
    if let Err(error) = exchange() {
        // No change to live. Put the new bundle back in staging in case the
        // caller retries a permission failure with administrator approval.
        if let Err(restore) = crate::install_safety::move_dir_replacing(&backup_contents, &staged_contents) {
            return Err(std::io::Error::other(format!(
                "{error}; failed to return the staged update from {}: {restore}", backup.display()
            )));
        }
        let _ = std::fs::remove_dir(backup);
        return Err(error);
    }
    if !macos_bundle_matches(live, expected) {
        if let Err(undo) = exchange() {
            return Err(std::io::Error::other(format!(
                "The installed app failed validation. Could not undo the exchange: {undo}. The previous app is kept at {}",
                backup.display()
            )));
        }
        // The old live Contents are in place. Only the failed replacement
        // remains at our backup path.
        if macos_bundle_matches(live, expected) {
            let _ = remove_macos_bundle_entry(backup);
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "installed app bundle failed identity validation",
        ));
    }
    // The backup was validated before the swap and stays a complete recovery
    // point until the new live bundle has passed the same identity check.
    if let Err(error) = remove_validated_macos_backup(backup, expected) {
        // The new live bundle is complete. Keep the install successful and
        // leave the validated backup for the next recovery pass.
        log::warn!("could not remove validated updater backup: {error}");
    }
    Ok(())
}

/// Move the backup's `Contents` back into the installed directory, keeping
/// the installed directory (and its Dock identity) when it is a real one.
/// Also restores a whole-bundle backup left by an older updater.
#[cfg(target_os = "macos")]
fn restore_macos_live_bundle(
    live: &Path,
    backup: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
) -> std::io::Result<()> {
    if !macos_bundle_matches(backup, expected) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "refusing to restore an incomplete or identity-mismatched updater backup",
        ));
    }
    match std::fs::symlink_metadata(live) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            remove_macos_bundle_entry(&live.join("Contents"))?;
        }
        Ok(_) => {
            remove_macos_bundle_entry(live)?;
            std::fs::create_dir(live)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(live)?,
        Err(error) => return Err(error),
    }
    std::fs::rename(backup.join("Contents"), live.join("Contents"))?;
    if !macos_bundle_matches(live, expected) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "restored updater backup failed identity validation",
        ));
    }
    // What is left of the backup has no `Contents`, so it is no longer a
    // recovery point. Recovery removes an empty one if this fails.
    if let Err(error) = remove_macos_bundle_entry(backup) {
        log::warn!("could not remove the emptied updater backup: {error}");
    }
    Ok(())
}

/// ROSI: an interrupted update leaves an empty, partly deleted or unreadable
/// folder at the backup path. A file, a link or another app is not ours.
#[cfg(target_os = "macos")]
fn macos_backup_is_leftover(
    backup: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
) -> bool {
    std::fs::symlink_metadata(backup).is_ok_and(|metadata| metadata.is_dir())
        && (std::fs::symlink_metadata(backup.join("Contents/Info.plist")).is_err()
            || crate::install_safety::macos_app_bundle_identity(backup)
                .is_some_and(|found| found.bundle_identifier == expected.bundle_identifier))
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MacosRecoveryDisposition {
    ReadyForUnprivilegedSwap,
    RequiresPrivilegedSwap,
}

#[cfg(target_os = "macos")]
fn recover_macos_live_bundle(
    live: &Path,
    backup: &Path,
    expected: &crate::install_safety::MacosBundleIdentity,
) -> Result<MacosRecoveryDisposition> {
    let live_complete = macos_bundle_matches(live, expected);
    let backup_complete = macos_bundle_matches(backup, expected);
    let backup_exists = match std::fs::symlink_metadata(backup) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    if live_complete {
        if backup_exists {
            let removed = if backup_complete {
                remove_validated_macos_backup(backup, expected)
            } else if macos_backup_is_leftover(backup, expected) {
                // Nothing can be restored from it, and nothing needs to be.
                remove_macos_bundle_entry(backup)
            } else {
                return Err(Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "The update needs the path {}, but something else is there. Move it away and try again.",
                        backup.display()
                    ),
                )));
            };
            return match removed {
                Ok(()) => Ok(MacosRecoveryDisposition::ReadyForUnprivilegedSwap),
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                    Ok(MacosRecoveryDisposition::RequiresPrivilegedSwap)
                }
                Err(error) => Err(error.into()),
            };
        }
        return Ok(MacosRecoveryDisposition::ReadyForUnprivilegedSwap);
    }
    if backup_complete {
        return match restore_macos_live_bundle(live, backup, expected) {
            Ok(()) => Ok(MacosRecoveryDisposition::ReadyForUnprivilegedSwap),
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                Ok(MacosRecoveryDisposition::RequiresPrivilegedSwap)
            }
            Err(error) => Err(error.into()),
        };
    }
    Err(Error::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "installed app is incomplete and no complete matching recovery backup exists",
    )))
}

#[cfg(target_os = "macos")]
fn extract_macos_app_archive(bytes: &[u8], dest_root: &Path) -> Result<()> {
    extract_macos_app_archive_with_limit(bytes, dest_root, MACOS_MAX_DECOMPRESSED_BYTES)
}

/// Upper bound for an extracted `.app` (a universal ROSI bundle is ~300 MB).
#[cfg(target_os = "macos")]
const MACOS_MAX_DECOMPRESSED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Per-arch `.app.tar.zst` archives are packed with `zstd --long=27`. Refuse
/// frames that ask for a larger window instead of allocating it.
#[cfg(target_os = "macos")]
const MACOS_ZSTD_WINDOW_LOG_MAX: u32 = 27;

/// `.app.tar.gz` (Tauri) or `.app.tar.zst` (ROSI per-arch), chosen by magic bytes.
#[cfg(target_os = "macos")]
fn macos_archive_decoder<'a>(bytes: &'a [u8]) -> Result<Box<dyn std::io::Read + 'a>> {
    const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
    const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
    let reader = std::io::Cursor::new(bytes);
    if bytes.starts_with(&ZSTD_MAGIC) {
        let mut decoder = zstd::stream::read::Decoder::new(reader)?;
        decoder.window_log_max(MACOS_ZSTD_WINDOW_LOG_MAX)?;
        return Ok(Box::new(decoder));
    }
    if bytes.starts_with(&GZIP_MAGIC) {
        return Ok(Box::new(flate2::read::GzDecoder::new(reader)));
    }
    Err(Error::InvalidUpdaterFormat)
}

#[cfg(target_os = "macos")]
fn extract_macos_app_archive_with_limit(
    bytes: &[u8],
    dest_root: &Path,
    max_decompressed_bytes: u64,
) -> Result<()> {
    use self::appimage_archive::BoundedArchiveReader;
    use crate::install_safety::{
        confined_symlink_target, confined_tar_member_relative, create_confined_parent_dirs,
        path_is_inside,
    };
    use tar::EntryType;

    let mut decompressed =
        BoundedArchiveReader::new(macos_archive_decoder(bytes)?, max_decompressed_bytes);
    let mut archive = tar::Archive::new(&mut decompressed);
    for entry in archive.entries()? {
        let mut entry = entry?;
        let entry_path = entry.path()?.into_owned();
        let relative = confined_tar_member_relative(&entry_path).map_err(|_| {
            Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "updater archive member path is not confined",
            ))
        })?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        let dest = dest_root.join(&relative);
        if !path_is_inside(dest_root, &dest) {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "updater archive member path is not confined",
            )));
        }
        let kind = entry.header().entry_type();
        if kind == EntryType::Link {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "hard links are not allowed in updater archives",
            )));
        }
        if kind.is_symlink() {
            let target = entry.link_name()?.ok_or_else(|| {
                Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "symlink is missing a target",
                ))
            })?;
            let parent = dest.parent().unwrap_or(dest_root);
            if !confined_symlink_target(dest_root, parent, target.as_ref()) {
                return Err(Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "symlink target escapes updater extract root",
                )));
            }
            create_confined_parent_dirs(dest_root, &dest)?;
            std::os::unix::fs::symlink(target.as_ref(), &dest)?;
            continue;
        }
        if kind.is_dir() {
            create_confined_parent_dirs(dest_root, &dest)?;
            match std::fs::symlink_metadata(&dest) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir(&dest)?;
                }
                Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
                Ok(_) => {
                    return Err(Error::Io(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "updater archive directory collides with a non-directory",
                    )));
                }
                Err(err) => return Err(err.into()),
            }
            continue;
        }
        if kind.is_file() || matches!(kind, EntryType::GNUSparse) {
            create_confined_parent_dirs(dest_root, &dest)?;
            entry.unpack(&dest)?;
            continue;
        }
        return Err(Error::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("unsupported updater archive member type {kind:?}"),
        )));
    }
    // A truncated stream can end on a member boundary, which `tar::Archive`
    // accepts. Require the full stream, both end blocks and nothing after them.
    decompressed.drain_and_check_trailer()
}

/// Gets the base target string used by the updater. If bundle type is available it
/// will be added to this string when selecting the download URL and signature.
/// `tauri::utils::platform::bundle_type` method is used to obtain current bundle type.
pub fn target() -> Option<String> {
    if let (Some(target), Some(arch)) = (updater_os(), updater_arch()) {
        Some(format!("{target}-{arch}"))
    } else {
        None
    }
}

fn updater_os() -> Option<&'static str> {
    if cfg!(target_os = "linux") {
        Some("linux")
    } else if cfg!(target_os = "macos") {
        // TODO shouldn't this be macos instead?
        Some("darwin")
    } else if cfg!(target_os = "windows") {
        Some("windows")
    } else {
        None
    }
}

fn updater_arch() -> Option<&'static str> {
    if cfg!(target_arch = "x86") {
        Some("i686")
    } else if cfg!(target_arch = "x86_64") {
        Some("x86_64")
    } else if cfg!(target_arch = "arm") {
        Some("armv7")
    } else if cfg!(target_arch = "aarch64") {
        Some("aarch64")
    } else if cfg!(target_arch = "riscv64") {
        Some("riscv64")
    } else {
        None
    }
}

/// Resolves the path the update must be installed to from the path of the application executable.
///
/// This is the directory holding the executable, except on macOS where the `.app` bundle path is
/// returned for executables living in `Contents/MacOS`.
///
/// # Errors
///
/// Returns [`Error::FailedToDetermineExtractPath`] when the path has no parent directory.
pub fn extract_path_from_executable(executable_path: &Path) -> Result<PathBuf> {
    // Return the path of the current executable by default
    // Example C:\Program Files\My App\
    let extract_path = executable_path
        .parent()
        .map(PathBuf::from)
        .ok_or(Error::FailedToDetermineExtractPath)?;

    // MacOS example binary is in /Applications/TestApp.app/Contents/MacOS/myApp
    // We need to get /Applications/<app>.app
    // TODO(lemarier): Need a better way here
    // Maybe we could search for <*.app> to get the right path
    #[cfg(target_os = "macos")]
    if extract_path
        .display()
        .to_string()
        .contains("Contents/MacOS")
    {
        return extract_path
            .parent()
            .map(PathBuf::from)
            .ok_or(Error::FailedToDetermineExtractPath)?
            .parent()
            .map(PathBuf::from)
            .ok_or(Error::FailedToDetermineExtractPath);
    }

    Ok(extract_path)
}

impl<'de> Deserialize<'de> for RemoteRelease {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct InnerRemoteRelease {
            #[serde(alias = "name", deserialize_with = "parse_version")]
            version: Version,
            notes: Option<String>,
            pub_date: Option<String>,
            platforms: Option<HashMap<String, ReleaseManifestPlatform>>,
            // dynamic platform response
            url: Option<Url>,
            signature: Option<String>,
        }

        let release = InnerRemoteRelease::deserialize(deserializer)?;

        let pub_date = if let Some(date) = release.pub_date {
            Some(
                OffsetDateTime::parse(&date, &time::format_description::well_known::Rfc3339)
                    .map_err(|e| DeError::custom(format!("invalid value for `pub_date`: {e}")))?,
            )
        } else {
            None
        };

        Ok(RemoteRelease {
            version: release.version,
            notes: release.notes,
            pub_date,
            data: if let Some(platforms) = release.platforms {
                RemoteReleaseInner::Static { platforms }
            } else {
                RemoteReleaseInner::Dynamic(ReleaseManifestPlatform {
                    url: release.url.ok_or_else(|| {
                        DeError::custom("the `url` field was not set on the updater response")
                    })?,
                    signature: release.signature.ok_or_else(|| {
                        DeError::custom("the `signature` field was not set on the updater response")
                    })?,
                })
            },
        })
    }
}

fn installer_for_bundle_type(bundle: Option<BundleType>) -> Option<Installer> {
    match bundle? {
        BundleType::Deb => Some(Installer::Deb),
        BundleType::Rpm => Some(Installer::Rpm),
        BundleType::AppImage => Some(Installer::AppImage),
        BundleType::Msi => Some(Installer::Msi),
        BundleType::Nsis => Some(Installer::Nsis),
        BundleType::App => Some(Installer::App), // App is also returned for Dmg type
        _ => None,
    }
}

fn parse_version<'de, D>(deserializer: D) -> std::result::Result<Version, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let str = String::deserialize(deserializer)?;

    Version::from_str(str.trim_start_matches('v')).map_err(serde::de::Error::custom)
}

// Validate signature
fn verify_signature(
    data: &[u8],
    release_signature: &str,
    pub_key: &str,
    announced_version: &str,
    require_signed_version: bool,
) -> Result<()> {
    // we need to convert the pub key
    let pub_key_decoded = base64_to_string(pub_key)?;
    let public_key = PublicKey::decode(&pub_key_decoded)?;
    let signature_base64_decoded = base64_to_string(release_signature)?;
    let signature = Signature::decode(&signature_base64_decoded)?;

    // Validate signature or bail out
    public_key.verify(data, &signature, true)?;

    // Only now is the trusted comment usable: minisign's global signature covers it, and
    // `verify` above is what checks that global signature. Reading it before this point would
    // be trusting attacker controlled data.
    verify_signed_version(
        signature.trusted_comment(),
        announced_version,
        require_signed_version,
    )
}

/// Checks the version the artifact was signed for against the version the update endpoint
/// announced.
///
/// The endpoint response is not signed, so its `version` field on its own does not prove which
/// release the `url` and `signature` actually point at. Comparing it against the signed version
/// is what stops a tampered response from pairing a new version number with an older release.
fn verify_signed_version(
    trusted_comment: &str,
    announced_version: &str,
    require_signed_version: bool,
) -> Result<()> {
    let Some(signed_version) = signed_version(trusted_comment) else {
        // Signatures produced before the Tauri CLI started recording the version carry none, so
        // this can only be enforced when the app opts in. Note that leaving it off means an
        // attacker can bypass the check outright by serving one of those older signatures.
        return if require_signed_version {
            Err(Error::MissingSignedVersion)
        } else {
            Ok(())
        };
    };

    // compare as semver so that equivalent spellings like `1.2.3` and `v1.2.3` match, falling
    // back to a literal comparison for versions that are not valid semver
    let matches = match (
        Version::from_str(signed_version.trim_start_matches('v')),
        Version::from_str(announced_version.trim_start_matches('v')),
    ) {
        (Ok(signed), Ok(announced)) => signed == announced,
        _ => signed_version == announced_version,
    };

    if matches {
        Ok(())
    } else {
        Err(Error::SignedVersionMismatch {
            signed: signed_version.to_string(),
            announced: announced_version.to_string(),
        })
    }
}

/// Reads the `version` field out of a signature's trusted comment, which the Tauri CLI writes as
/// tab separated `key:value` pairs, e.g. `timestamp:1700000000\tfile:app.tar.gz\tversion:1.2.3`.
fn signed_version(trusted_comment: &str) -> Option<&str> {
    trusted_comment
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
}

fn base64_to_string(base64_string: &str) -> Result<String> {
    let decoded_string = &base64::engine::general_purpose::STANDARD.decode(base64_string)?;
    let result = std::str::from_utf8(decoded_string)
        .map_err(|_| Error::SignatureUtf8(base64_string.into()))?
        .to_string();
    Ok(result)
}

#[cfg(windows)]
fn encode_wide(string: impl AsRef<OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    string
        .as_ref()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
trait PathExt {
    fn wrap_in_quotes(&self) -> Self;
}

#[cfg(windows)]
impl PathExt for PathBuf {
    fn wrap_in_quotes(&self) -> Self {
        let mut msi_path = OsString::from("\"");
        msi_path.push(self.as_os_str());
        msi_path.push("\"");
        PathBuf::from(msi_path)
    }
}

// adapted from https://github.com/rust-lang/rust/blob/1c047506f94cd2d05228eb992b0a6bbed1942349/library/std/src/sys/args/windows.rs#L174
#[cfg(windows)]
fn escape_nsis_current_exe_arg(arg: impl AsRef<OsStr>) -> OsString {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    let arg = arg.as_ref();
    let mut cmd: Vec<u16> = Vec::new();

    // compared to std we additionally escape `/` so that nsis won't interpret them as a beginning of an nsis argument.
    let quote = arg
        .as_encoded_bytes()
        .iter()
        .any(|c| *c == b' ' || *c == b'\t' || *c == b'/')
        || arg.is_empty();
    let escape = true;
    if quote {
        cmd.push('"' as u16);
    }
    let mut backslashes: usize = 0;
    for x in arg.encode_wide() {
        if escape {
            if x == '\\' as u16 {
                backslashes += 1;
            } else {
                if x == '"' as u16 {
                    // Add n+1 backslashes to total 2n+1 before internal '"'.
                    cmd.extend((0..=backslashes).map(|_| '\\' as u16));
                }
                backslashes = 0;
            }
        }
        cmd.push(x);
    }
    if quote {
        // Add n backslashes to total 2n before ending '"'.
        cmd.extend((0..backslashes).map(|_| '\\' as u16));
        cmd.push('"' as u16);
    }
    OsString::from_wide(&cmd)
}

#[cfg(windows)]
fn escape_msi_property_arg(arg: impl AsRef<OsStr>) -> String {
    let mut arg = arg.as_ref().to_string_lossy().to_string();

    // Otherwise this argument will get lost in ShellExecute
    if arg.is_empty() {
        return "\"\"\"\"".to_string();
    } else if !arg.contains(' ') && !arg.contains('"') {
        return arg;
    }

    if arg.contains('"') {
        arg = arg.replace('"', r#""""""#);
    }

    if arg.starts_with('-') {
        if let Some((a1, a2)) = arg.split_once('=') {
            format!("{a1}=\"\"{a2}\"\"")
        } else {
            format!("\"\"{arg}\"\"")
        }
    } else {
        format!("\"\"{arg}\"\"")
    }
}

#[cfg(test)]
mod offline_tests {
    use super::*;
    use serde_json::{Value, json};

    // A throwaway key pair generated with `tauri signer generate`, and the signature of the
    // payload `test` made with `tauri signer sign --app-version 2.0.0`.
    pub(super) const PUBLIC_KEY: &str = "untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe";
    pub(super) const SIGNATURE: &str = "untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==";
    // The public `test` payload vector from minisign-verify, signed without a version.
    const UNVERSIONED_PUBLIC_KEY: &str = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
    const UNVERSIONED_SIGNATURE: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1633700835\tfile:test\tprehashed\nwLMDjy9FLAuxZ3q4NlEvkgtyhrr0gtTu6KC4KBJdITbbOeAi1zBIYo0v4iTgt8jJpIidRJnp94ABQkJAgAooBQ==";

    pub(super) fn encode(value: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(value)
    }

    fn builder() -> UpdaterBuilder {
        let app = tauri::test::mock_app();
        let config = Config {
            pubkey: encode(PUBLIC_KEY),
            ..Default::default()
        };
        let mut builder = UpdaterBuilder::new(app.handle(), config)
            .target("test-target")
            .executable_path("runtime-path/app")
            .timeout(Duration::from_secs(30))
            .no_proxy()
            .configure_client(|_| panic!("unexpected network request"))
            .endpoints(vec!["https://example.invalid/update".parse().unwrap()])
            .unwrap();
        builder.current_version = Version::new(1, 0, 0);
        builder
    }

    fn updater() -> Updater {
        builder().build().unwrap()
    }

    fn manifest() -> Value {
        json!({
            "version": "2.0.0",
            "notes": "Cached release notes",
            "pub_date": "2025-01-01T00:00:00Z",
            "platforms": {
                "test-target": {
                    "url": "https://example.invalid/package",
                    "signature": encode(SIGNATURE)
                }
            }
        })
    }

    #[test]
    fn restores_release_metadata_with_runtime_context() {
        let updater = builder()
            .header("x-test", "runtime")
            .unwrap()
            .build()
            .unwrap();
        let mut metadata = manifest();
        metadata["extract_path"] = json!("untrusted-path");
        metadata["config"] = json!({ "pubkey": "untrusted-key" });
        let update = updater.restore_update(metadata.clone()).unwrap().unwrap();

        assert_eq!(update.raw_json, metadata);
        assert_eq!(update.current_version, "1.0.0");
        assert_eq!(update.version, "2.0.0");
        assert_eq!(update.body.as_deref(), Some("Cached release notes"));
        assert!(update.date.is_some());
        assert_eq!(update.target, "test-target");
        assert_eq!(update.extract_path, updater.extract_path);
        assert_eq!(update.context.config.pubkey, updater.context.config.pubkey);
        assert_eq!(update.headers, updater.headers);
        assert!(update.no_proxy);
        assert!(update.timeout.is_none());
        update.verify(b"test").unwrap();
    }

    #[test]
    fn restores_dynamic_manifests() {
        let update = updater()
            .restore_update(json!({
                "version": "2.0.0",
                "url": "https://example.invalid/dynamic-package",
                "signature": encode(SIGNATURE)
            }))
            .unwrap()
            .unwrap();
        assert_eq!(
            update.download_url.as_str(),
            "https://example.invalid/dynamic-package"
        );
        update.verify(b"test").unwrap();
    }

    #[test]
    fn respects_default_and_custom_version_comparators() {
        let mut updater = updater();
        for version in ["0.9.0", "1.0.0"] {
            let mut metadata = manifest();
            metadata["version"] = json!(version);
            assert!(updater.restore_update(metadata).unwrap().is_none());
        }
        updater.version_comparator = Some(Arc::new(|_, _| false));
        assert!(updater.restore_update(manifest()).unwrap().is_none());
        updater.version_comparator = Some(Arc::new(|current, release| release.version != current));
        let mut metadata = manifest();
        metadata["version"] = json!("0.9.0");
        assert!(updater.restore_update(metadata).unwrap().is_some());
    }

    #[test]
    fn stale_release_without_this_target_is_not_an_update() {
        let mut metadata = manifest();
        metadata["version"] = json!("0.9.0");
        metadata["platforms"] = json!({ "other-target": metadata["platforms"]["test-target"] });
        assert!(updater().restore_update(metadata).unwrap().is_none());
    }

    #[test]
    fn rejects_malformed_and_incompatible_manifests() {
        let updater = updater();
        assert!(updater.restore_update(json!({})).is_err());
        let mut metadata = manifest();
        metadata["platforms"] = json!({});
        assert!(matches!(
            updater.restore_update(metadata),
            Err(Error::TargetNotFound(_))
        ));
        let mut metadata = manifest();
        metadata["version"] = json!("not-a-version");
        assert!(updater.restore_update(metadata).is_err());
    }

    #[test]
    fn verifies_cached_bytes_and_rejects_tampering() {
        let mut update = updater().restore_update(manifest()).unwrap().unwrap();
        update.verify(b"test").unwrap();
        assert!(update.verify(b"tampered").is_err());
        update.signature = encode(&SIGNATURE.replace("file:payload", "file:other"));
        assert!(update.verify(b"test").is_err());
        update.signature = "invalid signature".into();
        assert!(update.verify(b"test").is_err());
        update.signature = encode(SIGNATURE);
        update.context.config.pubkey = encode(&PUBLIC_KEY.replace("RWTX", "RWTY"));
        assert!(update.verify(b"test").is_err());
    }

    #[test]
    fn install_rejects_bytes_that_do_not_match_the_signature() {
        let update = updater().restore_update(manifest()).unwrap().unwrap();
        assert!(matches!(
            update.install(b"tampered"),
            Err(Error::Minisign(_))
        ));
    }

    #[test]
    fn restored_updates_require_a_signed_version() {
        let mut builder = builder().pubkey(encode(UNVERSIONED_PUBLIC_KEY));
        builder.context.config.require_signed_version = false;
        let updater = builder.build().unwrap();
        let mut metadata = manifest();
        metadata["platforms"]["test-target"]["signature"] = json!(encode(UNVERSIONED_SIGNATURE));
        metadata["config"] = json!({ "requireSignedVersion": false });
        let update = updater.restore_update(metadata).unwrap().unwrap();
        assert!(matches!(
            update.verify(b"test"),
            Err(Error::MissingSignedVersion)
        ));
        assert!(matches!(
            update.install(b"test"),
            Err(Error::MissingSignedVersion)
        ));
    }

    #[test]
    fn restored_updates_reject_a_version_the_package_was_not_signed_for() {
        let mut metadata = manifest();
        metadata["version"] = json!("3.0.0");
        let update = updater().restore_update(metadata).unwrap().unwrap();
        assert!(matches!(
            update.verify(b"test"),
            Err(Error::SignedVersionMismatch { .. })
        ));
    }

    #[test]
    fn online_and_restored_updates_use_the_same_metadata() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let metadata = manifest();
        let response = metadata.to_string();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&mut socket);
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
            }
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
        });
        let mut updater = updater();
        updater.context.configure_client = None;
        updater.endpoints = vec![format!("http://{address}").parse().unwrap()];
        let online = tauri::async_runtime::block_on(updater.check())
            .unwrap()
            .unwrap();
        server.join().unwrap();
        let restored = updater
            .restore_update(online.raw_json.clone())
            .unwrap()
            .unwrap();
        assert_eq!(restored.raw_json, metadata);
        assert_eq!(restored.version, online.version);
        assert_eq!(restored.current_version, online.current_version);
        assert_eq!(restored.target, online.target);
        assert_eq!(restored.download_url, online.download_url);
        assert_eq!(restored.signature, online.signature);
        assert_eq!(restored.extract_path, online.extract_path);
        assert_eq!(restored.timeout, online.timeout);
        assert!(!online.context.config.require_signed_version);
        assert!(restored.context.config.require_signed_version);
    }

    /// ROSI validates both the live and the replacement image, so the fixtures
    /// must be structurally valid AppImages rather than bare ELF magic.
    #[cfg(target_os = "linux")]
    fn installed_appimage() -> Vec<u8> {
        super::appimage_install::test_fixtures::host_appimage(b'o')
    }

    /// An update for an executable AppImage installed in a fresh directory.
    #[cfg(target_os = "linux")]
    fn appimage_update() -> (tempfile::TempDir, PathBuf, Update) {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let appimage = dir.path().join("app.AppImage");
        std::fs::write(&appimage, installed_appimage()).unwrap();
        std::fs::set_permissions(&appimage, std::fs::Permissions::from_mode(0o755)).unwrap();
        let update = builder()
            .executable_path(&appimage)
            .build()
            .unwrap()
            .restore_update(manifest())
            .unwrap()
            .unwrap();
        (dir, appimage, update)
    }

    #[cfg(target_os = "linux")]
    fn new_appimage() -> Vec<u8> {
        super::appimage_install::test_fixtures::host_appimage(b'n')
    }

    #[cfg(all(target_os = "linux", feature = "zip"))]
    fn compressed_appimage(name: &str, contents: &[u8]) -> Vec<u8> {
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        archive.append_data(&mut header, name, contents).unwrap();
        archive.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn appimage_install_rejects_a_payload_that_is_not_an_appimage() {
        let (_dir, appimage, update) = appimage_update();
        // ROSI's validator reports a rejected payload as `InvalidData`.
        assert!(matches!(
            update.install_appimage(b"not an AppImage"),
            Err(Error::Io(err)) if err.kind() == std::io::ErrorKind::InvalidData
        ));
        assert_eq!(std::fs::read(&appimage).unwrap(), installed_appimage());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn appimage_install_writes_an_appimage_payload() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, appimage, update) = appimage_update();
        update.install_appimage(&new_appimage()).unwrap();
        assert_eq!(std::fs::read(&appimage).unwrap(), new_appimage());
        assert_eq!(
            std::fs::metadata(&appimage).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    #[test]
    #[cfg(all(target_os = "linux", feature = "zip"))]
    fn appimage_install_extracts_a_compressed_appimage() {
        let (_dir, appimage, update) = appimage_update();
        update
            .install_appimage(&compressed_appimage("app.AppImage", &new_appimage()))
            .unwrap();
        assert_eq!(std::fs::read(&appimage).unwrap(), new_appimage());
    }

    #[test]
    #[cfg(all(target_os = "linux", feature = "zip"))]
    fn appimage_install_restores_the_app_when_the_archive_has_no_appimage() {
        let (_dir, appimage, update) = appimage_update();
        assert!(matches!(
            update.install_appimage(&compressed_appimage("readme.txt", b"hello")),
            Err(Error::BinaryNotFoundInArchive)
        ));
        assert_eq!(std::fs::read(&appimage).unwrap(), installed_appimage());
    }

    #[test]
    #[cfg(all(target_os = "linux", not(feature = "zip")))]
    fn appimage_install_rejects_a_compressed_appimage_without_the_zip_feature() {
        let (_dir, appimage, update) = appimage_update();
        // the gzip magic, which is all the check looks at
        assert!(matches!(
            update.install_appimage(b"\x1f\x8b\x08\x00 compressed AppImage"),
            Err(Error::InvalidUpdaterFormat)
        ));
        assert_eq!(std::fs::read(&appimage).unwrap(), installed_appimage());
    }
}

#[cfg(test)]
mod tests {
    use super::{signed_version, verify_signed_version};
    use crate::error::Error;

    const CURRENT: &str = "timestamp:1700000000\tfile:app_1.2.3_x64.msi.zip\tversion:1.2.3";
    // signatures produced before the CLI started embedding the version
    const LEGACY: &str = "timestamp:1600000000\tfile:app_1.0.0_x64.msi.zip";

    #[test]
    fn reads_the_signed_version() {
        assert_eq!(signed_version(CURRENT), Some("1.2.3"));
        assert_eq!(signed_version(LEGACY), None);
        // must not match on a field that merely ends in `version:`
        assert_eq!(signed_version("timestamp:1\tfile:app-version:2.zip"), None);
    }

    #[test]
    fn accepts_a_matching_version() {
        assert!(verify_signed_version(CURRENT, "1.2.3", true).is_ok());
        assert!(verify_signed_version(CURRENT, "1.2.3", false).is_ok());
        // the endpoint and the CLI may spell the same version differently
        assert!(verify_signed_version(CURRENT, "v1.2.3", true).is_ok());
    }

    #[test]
    fn rejects_a_version_the_artifact_was_not_signed_for() {
        // the rollback the flag exists to stop: an old artifact announced as a new version
        let err = verify_signed_version(CURRENT, "9.9.9", false).unwrap_err();
        assert!(
            matches!(err, Error::SignedVersionMismatch { ref signed, ref announced }
                if signed == "1.2.3" && announced == "9.9.9"),
            "unexpected error: {err}"
        );
        // rejected regardless of whether the app opted in, since the signature does say
        // which version it covers
        assert!(verify_signed_version(CURRENT, "9.9.9", true).is_err());
        assert!(verify_signed_version(CURRENT, "1.2.4", true).is_err());
    }

    #[test]
    fn only_requires_a_signed_version_when_configured() {
        assert!(verify_signed_version(LEGACY, "9.9.9", false).is_ok());
        assert!(matches!(
            verify_signed_version(LEGACY, "9.9.9", true).unwrap_err(),
            Error::MissingSignedVersion
        ));
    }

    #[test]
    fn compares_non_semver_versions_literally() {
        let comment = "timestamp:1700000000\tfile:app.zip\tversion:2024-01-01";
        assert!(verify_signed_version(comment, "2024-01-01", true).is_ok());
        assert!(verify_signed_version(comment, "2024-01-02", true).is_err());
    }

    use super::{finish_windows_installer_launch, OnBeforeExit, Update, UpdaterContext};
    use crate::Config;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    fn round2_update_with_hook(before_exit: OnBeforeExit, cleanup: Arc<AtomicUsize>) -> Update {
        Update {
            body: None,
            current_version: "1.0.0".to_string(),
            version: "2.0.0".to_string(),
            date: None,
            target: "test".to_string(),
            download_url: url::Url::parse("https://example.invalid/update").unwrap(),
            signature: super::offline_tests::encode(super::offline_tests::SIGNATURE),
            raw_json: serde_json::Value::Null,
            timeout: None,
            proxy: None,
            no_proxy: false,
            headers: Default::default(),
            extract_path: std::path::PathBuf::from("/unused/round2-app"),
            executable_name: Some("rosi".to_string()),
            context: UpdaterContext {
                #[cfg(target_os = "macos")]
                run_on_main_thread: Arc::new(Box::new(|_| Ok(()))),
                config: Config {
                    pubkey: super::offline_tests::encode(super::offline_tests::PUBLIC_KEY),
                    ..Config::default()
                },
                #[cfg(windows)]
                app_name: "ROSI".to_string(),
                bundle_identifier: "run.rosie.rosi".to_string(),
                #[cfg(windows)]
                installer_args: Vec::new(),
                #[cfg(windows)]
                current_exe_args: Vec::new(),
                on_before_exit: Some(before_exit),
                #[cfg(windows)]
                on_windows_installer_launched: Some(Arc::new(move || {
                    cleanup.fetch_add(1, Ordering::SeqCst);
                })),
                #[cfg(windows)]
                restart_after_install: true,
                configure_client: None,
            },
        }
    }

    #[test]
    fn round2_actual_update_install_hook_failure_keeps_update_and_skips_cleanup() {
        let hook_calls = Arc::new(AtomicUsize::new(0));
        let hook_calls_in = Arc::clone(&hook_calls);
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let update = round2_update_with_hook(
            Arc::new(move || {
                hook_calls_in.fetch_add(1, Ordering::SeqCst);
                Err("round2 forced durable-state flush failure".to_string())
            }),
            Arc::clone(&cleanup_calls),
        );

        let error = update
            .install(b"test")
            .expect_err("a failed pre-install hook must reject the actual install call");
        assert!(matches!(
            error,
            Error::BeforeExit(message) if message == "round2 forced durable-state flush failure"
        ));
        assert_eq!(hook_calls.load(Ordering::SeqCst), 1);
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn round2_windows_cleanup_runs_only_after_a_successful_installer_launch() {
        let events = std::cell::RefCell::new(Vec::new());
        let failure = finish_windows_installer_launch(
            32,
            || events.borrow_mut().push("cleanup"),
            || events.borrow_mut().push("exit"),
        );
        assert!(failure.is_err());
        assert!(
            events.borrow().is_empty(),
            "failed launch must preserve Tauri resources"
        );

        finish_windows_installer_launch(
            33,
            || events.borrow_mut().push("cleanup"),
            || events.borrow_mut().push("exit"),
        )
        .expect("successful launch must finish cleanup and exit sequence");
        assert_eq!(&*events.borrow(), &["cleanup", "exit"]);
    }

    #[test]
    fn round2_download_cap_rejects_oversize_chunks_without_content_length() {
        let mut received = Vec::new();
        super::append_download_chunk(&mut received, b"123", None, 4)
            .expect("under-limit chunk should be accepted without a length header");
        let error = super::append_download_chunk(&mut received, b"45", None, 4)
            .expect_err("actual streamed size must be capped without Content-Length");
        assert!(error.to_string().contains("package exceeds"));
        assert_eq!(received, b"123", "over-limit bytes must not be buffered");
    }

    #[test]
    fn round2_download_cap_rejects_declared_oversize_and_actual_oversize() {
        let mut received = Vec::new();
        assert!(super::validate_download_content_length(Some(5), 4).is_err());
        assert!(super::append_download_chunk(&mut received, b"12345", Some(1), 4).is_err());
        assert!(received.is_empty(), "rejected bytes must not be buffered");
    }

    #[test]
    #[cfg(windows)]
    fn it_wraps_correctly() {
        use super::PathExt;
        use std::path::PathBuf;

        assert_eq!(
            PathBuf::from("C:\\Users\\Some User\\AppData\\tauri-example.exe").wrap_in_quotes(),
            PathBuf::from("\"C:\\Users\\Some User\\AppData\\tauri-example.exe\"")
        )
    }

    #[test]
    #[cfg(windows)]
    fn it_escapes_correctly_for_msi() {
        use crate::updater::escape_msi_property_arg;

        // Explanation for quotes:
        // The output of escape_msi_property_args() will be used in `LAUNCHAPPARGS=\"{HERE}\"`. This is the first quote level.
        // To escape a quotation mark we use a second quotation mark, so "" is interpreted as " later.
        // This means that the escaped strings can't ever have a single quotation mark!
        // Now there are 3 major things to look out for to not break the msiexec call:
        //   1) Wrap spaces in quotation marks, otherwise it will be interpreted as the end of the msiexec argument.
        //   2) Escape escaping quotation marks, otherwise they will either end the msiexec argument or be ignored.
        //   3) Escape emtpy args in quotation marks, otherwise the argument will get lost.
        let cases = [
            "something",
            "--flag",
            "--empty=",
            "--arg=value",
            "some space",                     // This simulates `./my-app "some string"`.
            "--arg value", // -> This simulates `./my-app "--arg value"`. Same as above but it triggers the startsWith(`-`) logic.
            "--arg=unwrapped space", // `./my-app --arg="unwrapped space"`
            "--arg=\"wrapped\"", // `./my-app --args=""wrapped""`
            "--arg=\"wrapped space\"", // `./my-app --args=""wrapped space""`
            "--arg=midword\"wrapped space\"", // `./my-app --args=midword""wrapped""`
            "",            // `./my-app '""'`
        ];
        let cases_escaped = [
            "something",
            "--flag",
            "--empty=",
            "--arg=value",
            "\"\"some space\"\"",
            "\"\"--arg value\"\"",
            "--arg=\"\"unwrapped space\"\"",
            r#"--arg=""""""wrapped"""""""#,
            r#"--arg=""""""wrapped space"""""""#,
            r#"--arg=""midword""""wrapped space"""""""#,
            "\"\"\"\"",
        ];

        // Just to be sure we didn't mess that up
        assert_eq!(cases.len(), cases_escaped.len());

        for (orig, escaped) in cases.iter().zip(cases_escaped) {
            assert_eq!(escape_msi_property_arg(orig), escaped);
        }
    }

    #[test]
    #[cfg(windows)]
    fn it_escapes_correctly_for_nsis() {
        use crate::updater::escape_nsis_current_exe_arg;
        use std::ffi::OsStr;

        let cases = [
            "something",
            "--flag",
            "--empty=",
            "--arg=value",
            "some space",                     // This simulates `./my-app "some string"`.
            "--arg value", // -> This simulates `./my-app "--arg value"`. Same as above but it triggers the startsWith(`-`) logic.
            "--arg=unwrapped space", // `./my-app --arg="unwrapped space"`
            "--arg=\"wrapped\"", // `./my-app --args=""wrapped""`
            "--arg=\"wrapped space\"", // `./my-app --args=""wrapped space""`
            "--arg=midword\"wrapped space\"", // `./my-app --args=midword""wrapped""`
            "",            // `./my-app '""'`
        ];
        // Note: These may not be the results we actually want (monitor this!).
        // We only make sure the implementation doesn't unintentionally change.
        let cases_escaped = [
            "something",
            "--flag",
            "--empty=",
            "--arg=value",
            "\"some space\"",
            "\"--arg value\"",
            "\"--arg=unwrapped space\"",
            "--arg=\\\"wrapped\\\"",
            "\"--arg=\\\"wrapped space\\\"\"",
            "\"--arg=midword\\\"wrapped space\\\"\"",
            "\"\"",
        ];

        // Just to be sure we didn't mess that up
        assert_eq!(cases.len(), cases_escaped.len());

        for (orig, escaped) in cases.iter().zip(cases_escaped) {
            assert_eq!(escape_nsis_current_exe_arg(OsStr::new(orig)), escaped);
        }
    }

    #[test]
    fn macos_admin_install_script_quotes_paths_via_handler_args() {
        use crate::install_safety::MACOS_PRIVILEGED_INSTALL_SCRIPT;
        assert!(
            MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("quoted form of"),
            "privileged install must quote paths with AppleScript quoted form of"
        );
        assert!(
            MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("backupPath"),
            "privileged install must restore from a sibling backup"
        );
        assert!(
            MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("CFBundleIdentifier")
                && MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("CFBundleExecutable"),
            "privileged install must validate bundle identity and executable"
        );
        assert!(
            MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("Contents/Resources")
                && MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("Contents/MacOS"),
            "privileged install must validate required bundle resources"
        );
        assert!(
            MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("/bin/test -d \\\"$SRC/Contents\\\""),
            "privileged install must verify Contents before deleting the backup"
        );
        assert!(
            !MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("rm -rf \" & quoted form of srcPath"),
            "privileged install must never rm -rf the live bundle via AppleScript concatenation"
        );
        assert!(
            !MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("Zinnia.app")
                && !MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("/Applications"),
            "script template must not embed filesystem paths"
        );
        let malicious = "/Applications/Don't '; touch /tmp/pwned; '.app";
        assert!(
            !MACOS_PRIVILEGED_INSTALL_SCRIPT.contains(malicious),
            "malicious path must stay outside the constant script body"
        );
    }
}

// e2e/updater-zst.failure-modes.md, Z01.
#[cfg(all(test, target_os = "macos"))]
mod macos_archive_tests {
    use super::{extract_macos_app_archive, extract_macos_app_archive_with_limit};
    use crate::error::Error;
    use std::io::Write;
    use tar::{EntryType, Header};

    const EXECUTABLE: &str = "ROSI.app/Contents/MacOS/ROSI";

    fn app_tar(payload: &[u8]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for dir in [
            "ROSI.app/",
            "ROSI.app/Contents/",
            "ROSI.app/Contents/MacOS/",
        ] {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Directory);
            header.set_mode(0o755);
            header.set_size(0);
            header.set_cksum();
            builder.append_data(&mut header, dir, &[][..]).unwrap();
        }
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_mode(0o755);
        header.set_size(payload.len() as u64);
        header.set_cksum();
        builder
            .append_data(&mut header, EXECUTABLE, payload)
            .unwrap();
        builder.into_inner().unwrap()
    }

    fn gzip(raw: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(raw).unwrap();
        encoder.finish().unwrap()
    }

    fn zstd_with_window_log(raw: &[u8], window_log: u32) -> Vec<u8> {
        let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3).unwrap();
        encoder.long_distance_matching(true).unwrap();
        encoder.window_log(window_log).unwrap();
        encoder.write_all(raw).unwrap();
        encoder.finish().unwrap()
    }

    fn zstd(raw: &[u8]) -> Vec<u8> {
        zstd_with_window_log(raw, 27)
    }

    fn extracted_executable(archive: &[u8]) -> crate::Result<Vec<u8>> {
        let dir = tempfile::tempdir().unwrap();
        extract_macos_app_archive(archive, dir.path())?;
        Ok(std::fs::read(dir.path().join("Contents/MacOS/ROSI")).unwrap())
    }

    #[test]
    fn gzip_and_zstd_archives_extract_the_same_bundle() {
        let payload = b"\xcf\xfa\xed\xfe rosi executable".repeat(64);
        let raw = app_tar(&payload);
        assert_eq!(extracted_executable(&gzip(&raw)).unwrap(), payload);
        assert_eq!(extracted_executable(&zstd(&raw)).unwrap(), payload);
    }

    #[test]
    fn rejects_a_truncated_zstd_archive() {
        let archive = zstd(&app_tar(&[7_u8; 64 * 1024]));
        let truncated = &archive[..archive.len() / 2];
        assert!(extracted_executable(truncated).is_err());
    }

    #[test]
    fn rejects_a_zstd_window_larger_than_the_cap() {
        // The frame header asks for a 256 MiB window; the content stays small.
        let archive = zstd_with_window_log(&app_tar(b"payload"), 28);
        assert!(extracted_executable(&archive).is_err());
    }

    #[test]
    fn stops_a_decompression_bomb_at_the_cap() {
        let archive = zstd(&app_tar(&vec![0_u8; 4 * 1024 * 1024]));
        assert!(archive.len() < 64 * 1024, "fixture must compress well");
        let dir = tempfile::tempdir().unwrap();
        assert!(extract_macos_app_archive_with_limit(&archive, dir.path(), 1024 * 1024).is_err());
    }

    #[test]
    fn rejects_trailing_data_after_the_zstd_frame() {
        let mut archive = zstd(&app_tar(b"payload"));
        archive.extend_from_slice(b"not a zstd frame");
        assert!(extracted_executable(&archive).is_err());
    }

    #[test]
    fn rejects_a_tar_stream_without_end_blocks() {
        let mut raw = app_tar(b"payload");
        raw.truncate(raw.len() - 1024);
        assert!(extracted_executable(&zstd(&raw)).is_err());
        assert!(extracted_executable(&gzip(&raw)).is_err());
    }

    #[test]
    fn rejects_unknown_archive_magic() {
        let raw = app_tar(b"payload");
        assert!(matches!(
            extracted_executable(&raw),
            Err(Error::InvalidUpdaterFormat)
        ));
    }

    #[test]
    fn keeps_member_confinement_for_zstd_archives() {
        let mut raw = Vec::new();
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_mode(0o644);
        header.set_size(1);
        // `set_path` refuses `..`; write the name bytes directly.
        header.as_gnu_mut().unwrap().name[..17].copy_from_slice(b"ROSI.app/../../x\0");
        header.set_cksum();
        raw.extend_from_slice(header.as_bytes());
        raw.extend_from_slice(&[b'x'; 512]);
        raw.extend_from_slice(&[0_u8; 1024]);
        assert!(extracted_executable(&zstd(&raw)).is_err());
    }

    /// Run by scripts/e2e-updater-zst.mjs against real release archives.
    #[test]
    #[ignore = "needs ROSI_UPDATER_ZST_E2E_ARCHIVES"]
    fn extracts_real_release_archives() {
        let paths = std::env::var("ROSI_UPDATER_ZST_E2E_ARCHIVES")
            .expect("ROSI_UPDATER_ZST_E2E_ARCHIVES lists archives separated by ':'");
        for path in paths.split(':').filter(|p| !p.is_empty()) {
            let bytes = std::fs::read(path).unwrap();
            let dir = tempfile::tempdir().unwrap();
            let started = std::time::Instant::now();
            extract_macos_app_archive(&bytes, dir.path())
                .unwrap_or_else(|err| panic!("{path}: {err}"));
            assert!(
                crate::install_safety::macos_app_bundle_complete(dir.path()),
                "{path}: extracted bundle is incomplete"
            );
            let aarch64_ok = crate::install_safety::macos_bundle_supports_runtime_host(
                dir.path(),
                "aarch64",
                false,
            );
            let x86_64_ok = crate::install_safety::macos_bundle_supports_runtime_host(
                dir.path(),
                "x86_64",
                false,
            );
            let rosetta_ok = crate::install_safety::macos_bundle_supports_runtime_host(
                dir.path(),
                "x86_64",
                true,
            );
            println!(
                "ROSI_UPDATER_ZST_E2E {path} extract_ms={} aarch64={aarch64_ok} x86_64={x86_64_ok} rosetta={rosetta_ok}",
                started.elapsed().as_millis()
            );
        }
    }
}

/// Failure modes: e2e/macos-update-dock.failure-modes.md (rows by number).
#[cfg(all(test, target_os = "macos"))]
mod macos_dock_identity_tests {
    use super::*;
    use crate::install_safety::{MacosBundleIdentity, MACOS_PRIVILEGED_INSTALL_SCRIPT};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::sync::Arc;

    const EXECUTABLES: [&str; 4] = ["rosi", "rosi-yt-dlp", "rosi-ffmpeg", "rosi-ffprobe"];

    fn identity() -> MacosBundleIdentity {
        MacosBundleIdentity {
            bundle_identifier: "run.rosie.rosi".into(),
            executable: "rosi".into(),
        }
    }

    /// A bundle the identity, completeness and host-architecture checks
    /// accept: each executable is the Mach-O header of this test binary.
    fn write_bundle(bundle: &Path, version: &str) {
        let header = {
            use std::io::Read;
            let mut bytes = vec![0u8; 4096];
            let mut file = std::fs::File::open(std::env::current_exe().unwrap()).unwrap();
            let read = file.read(&mut bytes).unwrap();
            bytes.truncate(read);
            bytes
        };
        let contents = bundle.join("Contents");
        std::fs::create_dir_all(contents.join("Resources")).unwrap();
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        std::fs::write(
            contents.join("Info.plist"),
            "<plist><dict><key>CFBundleIdentifier</key><string>run.rosie.rosi</string><key>CFBundleExecutable</key><string>rosi</string></dict></plist>",
        )
        .unwrap();
        std::fs::write(contents.join("Resources/version"), version).unwrap();
        for name in EXECUTABLES {
            let path = contents.join("MacOS").join(name);
            std::fs::write(&path, &header).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn version(bundle: &Path) -> String {
        std::fs::read_to_string(bundle.join("Contents/Resources/version")).unwrap()
    }

    fn inode(path: &Path) -> u64 {
        std::fs::metadata(path).unwrap().ino()
    }

    fn update_archive(version: &str) -> Vec<u8> {
        let stage = tempfile::tempdir().unwrap();
        write_bundle(&stage.path().join("ROSI.app"), version);
        let mut builder = tar::Builder::new(Vec::new());
        builder
            .append_dir_all("ROSI.app", stage.path().join("ROSI.app"))
            .unwrap();
        let raw = builder.into_inner().unwrap();
        let mut encoder =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        std::io::Write::write_all(&mut encoder, &raw).unwrap();
        encoder.finish().unwrap()
    }

    fn update_for(installed: &Path) -> Update {
        Update {
            body: None,
            current_version: "1.0.0".to_string(),
            version: "2.0.0".to_string(),
            date: None,
            target: "test".to_string(),
            download_url: url::Url::parse("https://example.invalid/update").unwrap(),
            signature: String::new(),
            raw_json: serde_json::Value::Null,
            timeout: None,
            proxy: None,
            no_proxy: false,
            headers: Default::default(),
            extract_path: installed.to_path_buf(),
            executable_name: Some("rosi".to_string()),
            context: UpdaterContext {
                run_on_main_thread: Arc::new(Box::new(|_| Ok(()))),
                config: Config::default(),
                bundle_identifier: "run.rosie.rosi".to_string(),
                on_before_exit: None,
                configure_client: None,
            },
        }
    }

    fn jxa(source: &str, args: &[&str]) -> String {
        let output = std::process::Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", source])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "osascript failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    /// A file reference URL names the directory by file id, the identity a
    /// running app's Dock tile follows when its bundle is renamed. A path
    /// bookmark is not used: it resolves by path while the path exists.
    fn file_reference(path: &Path) -> String {
        jxa(
            "ObjC.import('Foundation'); function run(argv) { const url = $.NSURL.fileURLWithPath(argv[0]).fileReferenceURL; if (url.isNil()) throw new Error('no file reference'); return ObjC.unwrap(url.absoluteString); }",
            &[path.to_str().unwrap()],
        )
    }

    /// The path the file id names now, or empty when the file is gone.
    fn resolve(reference: &str) -> PathBuf {
        PathBuf::from(jxa(
            "ObjC.import('Foundation'); function run(argv) { const url = $.NSURL.URLWithString(argv[0]).filePathURL; return url.isNil() ? '' : ObjC.unwrap(url.path); }",
            &[reference],
        ))
    }

    fn canonical(path: &Path) -> PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    }

    fn installed_fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("ROSI.app");
        write_bundle(&app, "old");
        let backup = crate::install_safety::macos_update_backup_path(&app).unwrap();
        (root, app, backup)
    }

    fn leftovers(root: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != "ROSI.app")
            .collect();
        names.sort();
        names
    }

    // Rows 1, 9, 10, plus a control proving the probe sees the old bug.
    #[test]
    fn macos_update_keeps_dock_identity() {
        // Control: after the old whole-bundle rename the file id is the backup.
        let (_control_root, control_app, control_backup) = installed_fixture();
        let control_mark = file_reference(&control_app);
        std::fs::rename(&control_app, &control_backup).unwrap();
        write_bundle(&control_app, "new");
        let control_resolved = resolve(&control_mark);
        assert_eq!(
            canonical(&control_resolved),
            canonical(&control_backup),
            "probe must detect the identity following a renamed bundle"
        );

        let (root, app, backup) = installed_fixture();
        let mark = file_reference(&app);
        let inode_before = inode(&app);
        let touched_before = std::fs::metadata(&app).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(20));

        update_for(&app).install_inner(&update_archive("new")).unwrap();

        let resolved = resolve(&mark);
        let inode_after = inode(&app);
        let touched_after = std::fs::metadata(&app).unwrap().modified().unwrap();
        let left = leftovers(root.path());
        assert_eq!(version(&app), "new");
        assert_eq!(inode_after, inode_before, "outer app directory must keep its file id");
        assert_eq!(canonical(&resolved), canonical(&app), "file id must still name the installed app");
        assert!(!backup.exists(), "backup must be removed after success");
        assert!(left.is_empty(), "staging or backup left next to the app: {left:?}");
        assert!(touched_after > touched_before, "installed app must be touched for LaunchServices");

        if let Ok(report) = std::env::var("ROSI_MACOS_DOCK_REPORT") {
            let json = serde_json::json!({
                "ok": true,
                "generatedAt": std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_secs(),
                "control": {
                    "oldWholeBundleRenameFileIdResolvedTo": "backup",
                },
                "contentsSwap": {
                    "outerInodeBefore": inode_before,
                    "outerInodeAfter": inode_after,
                    "fileIdResolvesToInstalledApp": true,
                    "installedVersion": version(&app),
                    "leftoversNextToApp": left,
                },
            });
            std::fs::write(report, format!("{}\n", serde_json::to_string_pretty(&json).unwrap()))
                .unwrap();
        }
    }

    // Row 2.
    #[test]
    fn macos_bad_staged_bundle_leaves_install_untouched() {
        let (root, app, _) = installed_fixture();
        let inode_before = inode(&app);
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Directory);
        header.set_mode(0o755);
        header.set_size(0);
        header.set_cksum();
        builder.append_data(&mut header, "ROSI.app/", &[][..]).unwrap();
        let mut encoder =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        std::io::Write::write_all(&mut encoder, &builder.into_inner().unwrap()).unwrap();
        assert!(update_for(&app).install_inner(&encoder.finish().unwrap()).is_err());
        assert_eq!(version(&app), "old");
        assert_eq!(inode(&app), inode_before);
        assert!(leftovers(root.path()).is_empty());
    }

    // Row 3.
    #[test]
    fn macos_failed_contents_move_restores_old_contents() {
        let (root, app, backup) = installed_fixture();
        let stage = tempfile::tempdir().unwrap();
        write_bundle(stage.path(), "new");
        let inode_before = inode(&app);
        let error = swap_macos_app_contents(
            stage.path(),
            &app,
            &backup,
            &identity(),
            |_, _| Ok(false),
            |_, dest| {
                std::fs::create_dir(dest)?;
                std::fs::write(dest.join("partial"), "incomplete")?;
                Err(std::io::Error::other("injected copy failure"))
            },
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("injected copy failure"),
            "{error}"
        );
        assert_eq!(version(&app), "old");
        assert!(!app.join("Contents/partial").exists());
        assert!(!app.join("Contents/Contents").exists());
        assert_eq!(inode(&app), inode_before);
        assert!(!backup.exists());
        assert!(leftovers(root.path()).is_empty());
    }

    // Row 4. A volume without RENAME_SWAP must never move the live Contents.
    #[test]
    fn macos_unsupported_exchange_defers_installation() {
        let (root, app, backup) = installed_fixture();
        let stage = tempfile::tempdir().unwrap();
        write_bundle(stage.path(), "new");
        let mark = file_reference(&app);
        let before = inode(&app.join("Contents"));
        let error = swap_macos_app_contents(
            stage.path(), &app, &backup, &identity(),
            |_, _| Ok(false),
            crate::install_safety::move_dir_replacing,
        ).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::Unsupported);
        assert_eq!(inode(&app.join("Contents")), before);
        assert_eq!(canonical(&resolve(&mark)), canonical(&app));
        assert_eq!(version(&app), "old");
        assert!(leftovers(root.path()).is_empty());
    }

    #[test]
    fn macos_failed_rollback_keeps_backup() {
        for unsupported in [false, true] {
            let (_root, app, backup) = installed_fixture();
            let stage = tempfile::tempdir().unwrap();
            write_bundle(stage.path(), "new");
            let invoked = std::cell::Cell::new(false);
            let error = swap_macos_app_contents(
                stage.path(), &app, &backup, &identity(),
                |staged, live| {
                    if invoked.replace(true) {
                        if unsupported { return Ok(false) }
                        return Err(std::io::Error::other("injected rollback failure"));
                    }
                    assert!(crate::install_safety::swap_dirs_atomically(staged, live)?);
                    std::fs::remove_file(live.join("MacOS/rosi-ffmpeg"))?;
                    Ok(true)
                },
                crate::install_safety::move_dir_replacing,
            ).unwrap_err();
            drop(stage);
            assert!(error.to_string().contains(backup.to_str().unwrap()), "{error}");
            assert_eq!(version(&backup), "old");
            assert!(macos_bundle_matches(&backup, &identity()));
        }
    }

    // Row 5.
    #[test]
    fn macos_update_retires_a_valid_earlier_backup() {
        let (root, app, backup) = installed_fixture();
        write_bundle(&backup, "older");
        update_for(&app).install_inner(&update_archive("new")).unwrap();
        assert_eq!(version(&app), "new");
        assert!(leftovers(root.path()).is_empty());
    }

    // Row 6, including a whole-bundle backup from the 5.0.x updater.
    #[test]
    fn macos_recovery_moves_backup_contents_into_installed_directory() {
        let (root, app, backup) = installed_fixture();
        let inode_before = inode(&app);
        std::fs::rename(app.join("Contents"), {
            std::fs::create_dir(&backup).unwrap();
            backup.join("Contents")
        })
        .unwrap();
        let disposition = recover_macos_live_bundle(&app, &backup, &identity()).unwrap();
        assert_eq!(disposition, MacosRecoveryDisposition::ReadyForUnprivilegedSwap);
        assert_eq!(version(&app), "old");
        assert_eq!(inode(&app), inode_before);
        assert!(leftovers(root.path()).is_empty());
    }

    // Row 7.
    #[test]
    fn macos_recovery_replaces_a_file_or_symlink_at_the_installed_path() {
        for kind in ["file", "symlink", "missing"] {
            let (root, app, backup) = installed_fixture();
            std::fs::rename(&app, &backup).unwrap();
            match kind {
                "file" => std::fs::write(&app, "not an app").unwrap(),
                "symlink" => std::os::unix::fs::symlink(&backup, &app).unwrap(),
                _ => {}
            }
            recover_macos_live_bundle(&app, &backup, &identity()).unwrap();
            let metadata = std::fs::symlink_metadata(&app).unwrap();
            assert!(metadata.is_dir() && !metadata.file_type().is_symlink(), "{kind}");
            assert_eq!(version(&app), "old", "{kind}");
            assert!(leftovers(root.path()).is_empty(), "{kind}");
        }
    }

    // Interrupted between creating the backup and moving Contents into it.
    #[test]
    fn macos_recovery_removes_an_empty_backup_shell() {
        let (root, app, backup) = installed_fixture();
        std::fs::create_dir(&backup).unwrap();
        update_for(&app).install_inner(&update_archive("new")).unwrap();
        assert_eq!(version(&app), "new");
        assert!(leftovers(root.path()).is_empty());
    }

    fn mode(path: &Path) -> u32 {
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(path).unwrap().permissions())
            & 0o777
    }

    fn set_mode(path: &Path, mode: u32) {
        let permissions = std::os::unix::fs::PermissionsExt::from_mode(mode);
        std::fs::set_permissions(path, permissions).unwrap();
    }

    // UPD-2, without an administrator.
    #[test]
    fn macos_recovery_removes_a_useless_backup_and_nothing_else() {
        for partial in ["Contents/Info.plist", "Contents/MacOS", "Contents"] {
            let (root, app, backup) = installed_fixture();
            write_bundle(&backup, "older");
            remove_macos_bundle_entry(&backup.join(partial)).unwrap();
            std::fs::write(backup.join("left"), "over").unwrap();
            update_for(&app).install_inner(&update_archive("new")).unwrap();
            assert_eq!(version(&app), "new", "{partial}");
            assert!(leftovers(root.path()).is_empty(), "{partial}");
        }

        for foreign in ["bundle", "file", "link"] {
            let (root, app, backup) = installed_fixture();
            let elsewhere = root.path().join("elsewhere");
            write_bundle(&elsewhere, "other");
            match foreign {
                "bundle" => {
                    write_bundle(&backup, "other");
                    let info = backup.join("Contents/Info.plist");
                    let text = std::fs::read_to_string(&info).unwrap();
                    let other = text.replace("run.rosie.rosi", "com.example.other");
                    assert_ne!(other, text);
                    std::fs::write(&info, other).unwrap();
                }
                "file" => std::fs::write(&backup, "not a folder").unwrap(),
                _ => std::os::unix::fs::symlink(&elsewhere, &backup).unwrap(),
            }
            let error = update_for(&app).install_inner(&update_archive("new")).unwrap_err();
            assert!(error.to_string().contains(backup.to_str().unwrap()), "{foreign}: {error}");
            assert_eq!(version(&app), "old", "{foreign}");
            assert!(std::fs::symlink_metadata(&backup).is_ok(), "{foreign}");
            assert_eq!(version(&elsewhere), "other", "{foreign}");
            let stage = tempfile::tempdir().unwrap();
            write_bundle(stage.path(), "new");
            if foreign != "link" {
                let script = MACOS_PRIVILEGED_INSTALL_SCRIPT;
                assert!(!run_admin_script(script, &app, stage.path(), &backup), "{foreign}");
                assert!(std::fs::symlink_metadata(&backup).is_ok(), "{foreign}");
                assert_eq!(version(&app), "old", "{foreign}");
            }
        }
    }

    fn run_admin_script(script: &str, app: &Path, stage: &Path, backup: &Path) -> bool {
        let body = script.replace(" with administrator privileges", "")
            + "\non run argv\nreturn installUpdate(item 1 of argv, item 2 of argv, item 3 of argv, item 4 of argv, item 5 of argv)\nend run\n";
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), body).unwrap();
        std::process::Command::new("/usr/bin/osascript")
            .arg(file.path())
            .args([app, stage, backup])
            .args(["run.rosie.rosi", "rosi"])
            .status()
            .unwrap()
            .success()
    }

    // Row 8: the real admin script, run as the current user.
    #[test]
    fn macos_admin_script_swaps_contents_and_rolls_back() {
        let (root, app, backup) = installed_fixture();
        let mark = file_reference(&app);
        let inode_before = inode(&app);

        let stage = tempfile::tempdir().unwrap();
        write_bundle(stage.path(), "new");
        assert!(run_admin_script(MACOS_PRIVILEGED_INSTALL_SCRIPT, &app, stage.path(), &backup));
        assert_eq!(version(&app), "new");
        assert_eq!(inode(&app), inode_before);
        assert!(!backup.exists());
        assert_eq!(canonical(&resolve(&mark)), canonical(&app));

        let step = "result=$(exchange) || exit 1";
        for (inject, installed, retained) in [
            ("exit 1", "new", "newer"),
            ("result=$(exchange) || exit 1; exit 1", "newer", "new"),
        ] {
            let failing = MACOS_PRIVILEGED_INSTALL_SCRIPT.replace(step, inject);
            assert_ne!(failing, MACOS_PRIVILEGED_INSTALL_SCRIPT, "fault injection must match");
            let stage = tempfile::tempdir().unwrap();
            write_bundle(stage.path(), "newer");
            assert!(!run_admin_script(&failing, &app, stage.path(), &backup));
            assert_eq!(version(&app), installed);
            assert_eq!(version(&backup), retained);
            assert!(macos_bundle_matches(&app, &identity()));
            assert_eq!(inode(&app), inode_before);
            assert_eq!(canonical(&resolve(&mark)), canonical(&app));
            std::fs::remove_dir_all(&backup).unwrap();
        }
        assert!(leftovers(root.path()).is_empty());

        // UPD-2: what an interrupted run leaves must not stop the next update.
        let failing = MACOS_PRIVILEGED_INSTALL_SCRIPT.replace(step, "exit 1");
        let stage = tempfile::tempdir().unwrap();
        write_bundle(stage.path(), "newer");
        assert!(!run_admin_script(&failing, &app, stage.path(), &backup));
        assert_eq!(mode(&backup), 0o755, "the next update must be able to read the backup");
        set_mode(&backup, 0o000);
        assert_eq!(
            recover_macos_live_bundle(&app, &backup, &identity()).unwrap(),
            MacosRecoveryDisposition::RequiresPrivilegedSwap
        );
        set_mode(&backup, 0o700);
        for partial in ["Contents/Info.plist", "Contents/MacOS", "Contents"] {
            if !backup.exists() {
                write_bundle(&backup, "partial");
            }
            remove_macos_bundle_entry(&backup.join(partial)).unwrap();
            std::fs::write(backup.join("left"), "over").unwrap();
            let stage = tempfile::tempdir().unwrap();
            write_bundle(stage.path(), partial);
            assert!(
                run_admin_script(MACOS_PRIVILEGED_INSTALL_SCRIPT, &app, stage.path(), &backup),
                "{partial}"
            );
            assert_eq!(version(&app), partial);
            assert_eq!(inode(&app), inode_before);
            assert!(leftovers(root.path()).is_empty(), "{partial}");
        }

        // Recovery inside the script: installed Contents missing, backup complete.
        std::fs::create_dir(&backup).unwrap();
        std::fs::rename(app.join("Contents"), backup.join("Contents")).unwrap();
        let stage = tempfile::tempdir().unwrap();
        write_bundle(stage.path(), "newest");
        assert!(run_admin_script(MACOS_PRIVILEGED_INSTALL_SCRIPT, &app, stage.path(), &backup));
        assert_eq!(version(&app), "newest");
        assert_eq!(inode(&app), inode_before);
        assert!(leftovers(root.path()).is_empty());
    }
}
