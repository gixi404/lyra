use super::auth::TokenProvider;
use super::types::{
    CreateOrConflict, DriveFileMetadata, OwnershipVerificationError, ProtocolCompatibility,
    RemoteItemStatus, ResourceKind, APP_PROP_ACCT, APP_PROP_ID, APP_PROP_KIND, APP_PROP_MIN_R,
    APP_PROP_MIN_W, APP_PROP_OWNER, APP_PROP_OWNER_VALUE, APP_PROP_PROTO,
    CURRENT_PROTOCOL_VERSION, MIN_SUPPORTED_READ_PROTOCOL,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

#[allow(dead_code)]
pub const MAX_GENERATE_IDS_BATCH: usize = 1000;
#[allow(dead_code)]
const FULL_ITEM_FIELDS: &str = "id,name,mimeType,modifiedTime,createdTime,md5Checksum,headRevisionId,trashed,parents,appProperties";

#[allow(dead_code)]
#[derive(Deserialize, Debug)]
struct GeneratedIdsResponse {
    #[serde(default)]
    ids: Vec<String>,
}

#[allow(dead_code)]
#[derive(Deserialize, Debug)]
struct GoogleErrorBody {
    error: Option<GoogleErrorDetail>,
}

#[allow(dead_code)]
#[derive(Deserialize, Debug)]
struct GoogleErrorDetail {
    #[serde(default)]
    message: String,
    #[serde(default)]
    errors: Vec<GoogleErrorReasonEntry>,
}

#[allow(dead_code)]
#[derive(Deserialize, Debug)]
struct GoogleErrorReasonEntry {
    #[serde(default)]
    reason: String,
    #[serde(default)]
    message: String,
}

#[allow(dead_code)]
pub fn classify_forbidden_response(
    body_text: &str,
    retry_after_secs: Option<u64>,
) -> RemoteItemStatus {
    let parsed = serde_json::from_str::<GoogleErrorBody>(body_text).ok();
    let detail = parsed.as_ref().and_then(|b| b.error.as_ref());
    let first_reason = detail
        .and_then(|d| d.errors.first())
        .map(|e| e.reason.trim().to_string())
        .unwrap_or_default();
    let msg = detail
        .and_then(|d| {
            d.errors
                .first()
                .map(|e| e.message.clone())
                .filter(|m| !m.is_empty())
                .or_else(|| (!d.message.is_empty()).then(|| d.message.clone()))
        })
        .unwrap_or_else(|| body_text.to_string());

    match first_reason.as_str() {
        "rateLimitExceeded" | "userRateLimitExceeded" | "sharingRateLimitExceeded" => {
            RemoteItemStatus::RateLimited { retry_after_secs }
        }
        "storageQuotaExceeded" | "quotaExceeded" => RemoteItemStatus::QuotaExceeded,
        "insufficientFilePermissions"
        | "appNotAuthorizedToFile"
        | "insufficientPermissions"
        | "domainPolicy"
        | "forbidden" => RemoteItemStatus::AccessLost {
            reason: first_reason,
        },
        "" => RemoteItemStatus::AccessLost {
            reason: "forbidden".to_string(),
        },
        other => RemoteItemStatus::Restricted {
            reason: other.to_string(),
            message: msg,
        },
    }
}

#[allow(dead_code)]
pub fn check_protocol_compatibility(meta: &DriveFileMetadata) -> ProtocolCompatibility {
    let Some(ref props) = meta.app_properties else {
        return ProtocolCompatibility::LegacyUpgradeable;
    };
    let Some(proto_raw) = props.get(APP_PROP_PROTO) else {
        return ProtocolCompatibility::LegacyUpgradeable;
    };
    let Ok(proto) = proto_raw.trim().parse::<u32>() else {
        return ProtocolCompatibility::Unsupported {
            reason: format!("Etiqueta lyra_proto inválida: '{proto_raw}'"),
        };
    };
    let min_r = match props.get(APP_PROP_MIN_R) {
        Some(raw) => match raw.trim().parse::<u32>() {
            Ok(v) => v,
            Err(_) => {
                return ProtocolCompatibility::Unsupported {
                    reason: format!("Etiqueta lyra_min_r inválida: '{raw}'"),
                };
            }
        },
        None => proto,
    };
    let min_w = match props.get(APP_PROP_MIN_W) {
        Some(raw) => match raw.trim().parse::<u32>() {
            Ok(v) => v,
            Err(_) => {
                return ProtocolCompatibility::Unsupported {
                    reason: format!("Etiqueta lyra_min_w inválida: '{raw}'"),
                };
            }
        },
        None => proto,
    };

    if CURRENT_PROTOCOL_VERSION < min_r || proto < MIN_SUPPORTED_READ_PROTOCOL {
        return ProtocolCompatibility::Unsupported {
            reason: format!(
                "Protocolo remoto v{proto} (min_r={min_r}, min_w={min_w}) incompatible con este cliente v{CURRENT_PROTOCOL_VERSION}"
            ),
        };
    }
    if CURRENT_PROTOCOL_VERSION < min_w {
        return ProtocolCompatibility::ReadOnlyIncompatible { min_writer: min_w };
    }
    if proto < CURRENT_PROTOCOL_VERSION {
        return ProtocolCompatibility::LegacyUpgradeable;
    }
    ProtocolCompatibility::Compatible
}

/// Verificación integral multifactor de propiedad en Drive:
/// exige conjuntamente marca de dueño, cuenta (`lyra_acct`), tipo (`lyra_kind`),
/// `lyra_id`, `drive_id` de manifiesto (si ya estaba rastreado), MIME coherente,
/// protocolo legible y cadena jerárquica ininterrumpida hasta `verified_root_id`.
#[allow(dead_code)]
pub fn verify_remote_ownership(
    meta: &DriveFileMetadata,
    expected_account_key: &str,
    expected_kind: ResourceKind,
    expected_lyra_id: Option<&str>,
    expected_manifest_drive_id: Option<&str>,
    verified_root_id: Option<&str>,
    items_by_id: &HashMap<String, DriveFileMetadata>,
) -> Result<ProtocolCompatibility, OwnershipVerificationError> {
    if let Some(expected_did) = expected_manifest_drive_id {
        if meta.id != expected_did {
            return Err(OwnershipVerificationError::ManifestDriveIdMismatch);
        }
    }

    let is_folder_mime = meta.mime_type.as_deref() == Some("application/vnd.google-apps.folder");
    match expected_kind {
        ResourceKind::Root | ResourceKind::Folder | ResourceKind::TombstonesDir => {
            if !is_folder_mime {
                return Err(OwnershipVerificationError::MimeMismatch);
            }
        }
        ResourceKind::Note | ResourceKind::Meta | ResourceKind::Tombstone => {
            if is_folder_mime
                || meta
                    .mime_type
                    .as_deref()
                    .is_some_and(|m| m.starts_with("application/vnd.google-apps."))
            {
                return Err(OwnershipVerificationError::MimeMismatch);
            }
        }
    }

    let props = meta
        .app_properties
        .as_ref()
        .ok_or(OwnershipVerificationError::MissingOrInvalidOwner)?;

    if props.get(APP_PROP_OWNER).map(String::as_str) != Some(APP_PROP_OWNER_VALUE) {
        return Err(OwnershipVerificationError::MissingOrInvalidOwner);
    }
    if props.get(APP_PROP_KIND).map(String::as_str) != Some(expected_kind.as_str()) {
        return Err(OwnershipVerificationError::KindMismatch);
    }
    let actual_lyra_id = props
        .get(APP_PROP_ID)
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(OwnershipVerificationError::IdMismatch)?;
    if let Some(expected_id) = expected_lyra_id {
        if actual_lyra_id != expected_id {
            return Err(OwnershipVerificationError::IdMismatch);
        }
    }

    let actual_acct = props
        .get(APP_PROP_ACCT)
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(OwnershipVerificationError::AccountMismatch)?;
    if actual_acct != expected_account_key {
        return Err(OwnershipVerificationError::AccountMismatch);
    }

    let proto_compat = check_protocol_compatibility(meta);
    if let ProtocolCompatibility::Unsupported { reason } = &proto_compat {
        return Err(OwnershipVerificationError::ProtocolUnsupported(reason.clone()));
    }

    if expected_kind != ResourceKind::Root {
        let root_id = verified_root_id.ok_or_else(|| {
            OwnershipVerificationError::InvalidParentHierarchy("Falta raíz verificada".to_string())
        })?;
        let mut cursor_id = meta.id.as_str();
        let mut visited = HashSet::new();
        let mut reached_root = false;

        for _ in 0..128 {
            if !visited.insert(cursor_id.to_string()) {
                return Err(OwnershipVerificationError::InvalidParentHierarchy(
                    "Ciclo detectado en cadena de parents".to_string(),
                ));
            }
            let current = if cursor_id == meta.id {
                meta
            } else {
                items_by_id.get(cursor_id).ok_or_else(|| {
                    OwnershipVerificationError::InvalidParentHierarchy(format!(
                        "Padre '{cursor_id}' ausente en el escaneo verificado"
                    ))
                })?
            };

            let parents = current.parents.as_ref().ok_or_else(|| {
                OwnershipVerificationError::InvalidParentHierarchy(format!(
                    "'{cursor_id}' no informa parents"
                ))
            })?;
            if parents.len() != 1 {
                return Err(OwnershipVerificationError::InvalidParentHierarchy(format!(
                    "'{cursor_id}' tiene {} parents (se requiere exactamente 1)",
                    parents.len()
                )));
            }
            let parent_id = &parents[0];
            if parent_id == root_id {
                reached_root = true;
                break;
            }
            let parent_meta = items_by_id.get(parent_id).ok_or_else(|| {
                OwnershipVerificationError::InvalidParentHierarchy(format!(
                    "Ancestro '{parent_id}' no pertenece al árbol verificado"
                ))
            })?;
            let parent_props = parent_meta
                .app_properties
                .as_ref()
                .ok_or(OwnershipVerificationError::MissingOrInvalidOwner)?;
            if parent_props.get(APP_PROP_OWNER).map(String::as_str) != Some(APP_PROP_OWNER_VALUE)
                || parent_props.get(APP_PROP_ACCT).map(String::as_str) != Some(expected_account_key)
                || parent_props.get(APP_PROP_KIND).map(String::as_str)
                    != Some(ResourceKind::Folder.as_str())
                    && parent_props.get(APP_PROP_KIND).map(String::as_str)
                        != Some(ResourceKind::TombstonesDir.as_str())
            {
                return Err(OwnershipVerificationError::InvalidParentHierarchy(format!(
                    "Ancestro '{parent_id}' no superó verificación de propiedad"
                )));
            }
            cursor_id = parent_id.as_str();
        }

        if !reached_root {
            return Err(OwnershipVerificationError::InvalidParentHierarchy(
                "La cadena de parents no alcanza la raíz verificada de Lyra".to_string(),
            ));
        }
    }

    Ok(proto_compat)
}

#[cfg(test)]
thread_local! { pub(crate) static NETWORK_ACCESS_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileListResponse {
    #[serde(default)]
    pub files: Vec<DriveFileMetadata>,
    pub next_page_token: Option<String>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteFileStatus {
    Trashed,
    NotFound,
    Forbidden,
    Active(DriveFileMetadata),
}

/// Genera un `boundary` multipart aleatorio de 128 bits (32 dígitos hexadecimales).
fn random_multipart_boundary() -> String {
    format!("lyra-{:032x}", rand::random::<u128>())
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|window| window == needle)
}

/// Construye un cuerpo `multipart/related` (metadatos JSON + contenido) con un `boundary`
/// aleatorio por petición. Si el delimitador aparece en los metadatos o en el contenido
/// (colisión), se genera otro, de modo que el payload nunca se corrompe.
pub(crate) fn build_multipart_related(metadata_json: &str, mime: &str, content: &[u8]) -> (String, Vec<u8>) {
    build_multipart_related_with(metadata_json, mime, content, random_multipart_boundary)
}

fn build_multipart_related_with(
    metadata_json: &str,
    mime: &str,
    content: &[u8],
    mut next_boundary: impl FnMut() -> String,
) -> (String, Vec<u8>) {
    loop {
        let boundary = next_boundary();
        let delimiter = format!("--{boundary}");
        if contains_subslice(metadata_json.as_bytes(), delimiter.as_bytes())
            || contains_subslice(content, delimiter.as_bytes())
        {
            continue;
        }
        let mut body = Vec::with_capacity(content.len() + metadata_json.len() + 256);
        body.extend_from_slice(format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").as_bytes());
        body.extend_from_slice(metadata_json.as_bytes());
        body.extend_from_slice(format!("\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
        body.extend_from_slice(content);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        return (boundary, body);
    }
}

pub fn mime_type_for_file(file_name: &str) -> &'static str {
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".markdown") {
        "text/markdown; charset=utf-8"
    } else if lower.ends_with(".json") || lower.ends_with(".jsonc") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".xml") {
        "text/xml; charset=utf-8"
    } else if lower.ends_with(".css") || lower.ends_with(".scss") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".jsx") || lower.ends_with(".ts") || lower.ends_with(".tsx") {
        "text/javascript; charset=utf-8"
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        "text/yaml; charset=utf-8"
    } else if lower.ends_with(".csv") {
        "text/csv; charset=utf-8"
    } else {
        "text/plain; charset=utf-8"
    }
}

#[derive(Clone)]
pub struct DriveClient {
    client: reqwest::Client,
    pub base_url: String,
    pub upload_url: String,
    token_provider: Option<Arc<dyn TokenProvider>>,
}

impl DriveClient {
    #[allow(dead_code)]
    pub fn new() -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP de Drive: {e}"))?;
        Ok(Self {
            client,
            base_url: "https://www.googleapis.com".to_string(),
            upload_url: "https://www.googleapis.com/upload/drive/v3".to_string(),
            token_provider: None,
        })
    }

    /// Cliente ligado a una cuenta y época concretas. Si la cuenta cambia a
    /// mitad de una operación, las peticiones fallan cerradas.
    pub fn new_with_app_for_account(
        app: &tauri::AppHandle,
        account_key: &str,
        epoch: u64,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP de Drive: {e}"))?;
        Ok(Self {
            client,
            base_url: "https://www.googleapis.com".to_string(),
            upload_url: "https://www.googleapis.com/upload/drive/v3".to_string(),
            token_provider: Some(Arc::new(super::auth::TauriTokenProvider::new_for_account(
                app.clone(),
                account_key.to_string(),
                epoch,
            ))),
        })
    }

    #[allow(dead_code)]
    pub fn new_with_provider(token_provider: Arc<dyn TokenProvider>) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP de Drive: {e}"))?;
        Ok(Self {
            client,
            base_url: "https://www.googleapis.com".to_string(),
            upload_url: "https://www.googleapis.com/upload/drive/v3".to_string(),
            token_provider: Some(token_provider),
        })
    }

    #[cfg(test)]
    pub fn new_with_base_url(base_url: String) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP de prueba: {e}"))?;
        Ok(Self {
            client,
            upload_url: format!("{base_url}/upload/drive/v3"),
            base_url,
            token_provider: None,
        })
    }

    #[cfg(test)]
    pub fn new_with_provider_and_base_url(
        token_provider: Arc<dyn TokenProvider>,
        base_url: String,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("Error creando cliente HTTP de prueba: {e}"))?;
        Ok(Self {
            client,
            upload_url: format!("{base_url}/upload/drive/v3"),
            base_url,
            token_provider: Some(token_provider),
        })
    }

    /// Ejecuta una petición HTTP con autorización Bearer:
    /// - Si la respuesta es HTTP 401 y hay un `token_provider` configurado, renueva el token
    ///   y reintenta la petición exactamente una sola vez.
    /// - Si la respuesta es HTTP 429 o error de servidor (500, 502, 503, 504), aplica reintento
    ///   con retroceso exponencial y jitter (respetando la cabecera Retry-After si existe).
    async fn execute_with_auth<F, Fut>(&self, token_override: &str, make_req: F) -> Result<reqwest::Response, String>
    where
        F: Fn(String) -> Fut,
        Fut: std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
    {
        self.execute_with_auth_idempotent(token_override, true, make_req).await
    }

    async fn execute_with_auth_idempotent<F, Fut>(
        &self,
        token_override: &str,
        is_idempotent: bool,
        make_req: F,
    ) -> Result<reqwest::Response, String>
    where
        F: Fn(String) -> Fut,
        Fut: std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
    {
        #[cfg(test)] NETWORK_ACCESS_COUNT.with(|count| count.set(count.get() + 1));
        let mut current_token = if !token_override.trim().is_empty() {
            token_override.to_string()
        } else if let Some(ref provider) = self.token_provider {
            provider.get_token().await?
        } else {
            return Err("No se proveyó token de acceso ni proveedor de tokens.".to_string());
        };

        let mut token_refreshed = false;
        let max_transient_retries = 2;
        let mut attempt = 0;

        loop {
            let res = make_req(current_token.clone())
                .await
                .map_err(|e| format!("Error en petición HTTP: {e}"))?;

            if res.status() == reqwest::StatusCode::UNAUTHORIZED && !token_refreshed {
                if let Some(ref provider) = self.token_provider {
                    match provider.refresh_token(&current_token).await {
                        Ok(new_token) => {
                            token_refreshed = true;
                            current_token = new_token;
                            continue;
                        }
                        Err(e) => return Err(e.to_string()),
                    }
                }
            }

            let status = res.status();
            let is_rate_limit = status == reqwest::StatusCode::TOO_MANY_REQUESTS;
            let is_server_error = status == reqwest::StatusCode::INTERNAL_SERVER_ERROR
                || status == reqwest::StatusCode::BAD_GATEWAY
                || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
                || status == reqwest::StatusCode::GATEWAY_TIMEOUT;

            // Para solicitudes no idempotentes (POST), reintentar únicamente ante 429
            // (rechazado por cuota antes de procesar). Evita crear duplicados si Google
            // ejecutó la creación pero falló al confirmar (500/503).
            let should_retry = is_rate_limit || (is_idempotent && is_server_error);

            if should_retry && attempt < max_transient_retries {
                attempt += 1;
                let retry_after_secs = res
                    .headers()
                    .get("Retry-After")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);

                let delay_ms = if retry_after_secs > 0 {
                    (retry_after_secs * 1000).min(5000)
                } else if cfg!(test) {
                    5
                } else {
                    let jitter: u64 = rand::random::<u64>() % 100;
                    (250 * (1 << attempt) + jitter).min(3000)
                };

                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                continue;
            }

            return Ok(res);
        }
    }

    pub async fn get_or_create_lyra_folder(&self, token: &str) -> Result<String, String> {
        let query = "name = 'lyra' and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
        let list_url = format!(
            "{}/drive/v3/files?q={}&spaces=drive&fields=files(id,name)",
            self.base_url,
            url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>()
        );

        let res = self
            .execute_with_auth(token, |tok| self.client.get(&list_url).bearer_auth(tok).send())
            .await?;

        if !res.status().is_success() {
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error en respuesta al buscar carpeta 'lyra': {err}"));
        }

        let list_data: FileListResponse = res
            .json()
            .await
            .map_err(|e| format!("Error al decodificar lista de carpetas: {e}"))?;

        if let Some(folder) = list_data.files.into_iter().next() {
            return Ok(folder.id);
        }

        // Crear carpeta 'lyra' en la raíz
        let create_body = json!({
            "name": "lyra",
            "mimeType": "application/vnd.google-apps.folder",
        });

        let create_url = format!("{}/drive/v3/files", self.base_url);
        let create_res = self
            .execute_with_auth_idempotent(token, false, |tok| {
                self.client.post(&create_url).bearer_auth(tok).json(&create_body).send()
            })
            .await?;

        if !create_res.status().is_success() {
            let status = create_res.status();
            let err = create_res.text().await.unwrap_or_default();
            return Err(format!("Google Drive rechazó la creación de la carpeta 'lyra' (HTTP {status}): {err}"));
        }

        let folder_meta: DriveFileMetadata = create_res
            .json()
            .await
            .map_err(|e| format!("Error decodificando metadatos de carpeta creada: {e}"))?;

        Ok(folder_meta.id)
    }

    pub async fn list_child_folders(
        &self, token: &str, parent_id: &str, folder_name: &str,
    ) -> Result<Vec<String>, String> {
        let query = format!("'{}' in parents and name = '{}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false", parent_id, folder_name);
        let encoded = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();
        let url = format!("{}/drive/v3/files?q={encoded}&spaces=drive&fields=nextPageToken,files(id,name)&pageSize=1000", self.base_url);
        let res = self.execute_with_auth(token, |tok| self.client.get(&url).bearer_auth(tok).send()).await?;
        if !res.status().is_success() {
            return Err(format!("Cannot list archive folders (HTTP {})", res.status()));
        }
        let data: FileListResponse = res.json().await.map_err(|e| format!("Invalid archive folder listing: {e}"))?;
        Ok(data.files.into_iter().filter(|f| f.name == folder_name && !f.id.is_empty()).map(|f| f.id).collect())
    }

    pub async fn create_child_folder(
        &self, token: &str, parent_id: &str, folder_name: &str,
    ) -> Result<String, String> {
        let url = format!("{}/drive/v3/files?fields=id,name", self.base_url);
        let body = json!({"name": folder_name, "mimeType": "application/vnd.google-apps.folder", "parents": [parent_id]});
        let res = self.execute_with_auth_idempotent(token, false, |tok| {
            self.client.post(&url).bearer_auth(tok).json(&body).send()
        }).await?;
        if !res.status().is_success() {
            return Err(format!("Cannot create archive folder (HTTP {})", res.status()));
        }
        let meta: DriveFileMetadata = res.json().await.map_err(|e| format!("Invalid archive folder response: {e}"))?;
        if meta.id.is_empty() { return Err("Archive folder response lacks an ID".to_string()) }
        Ok(meta.id)
    }

    pub async fn list_files_in_folder(
        &self,
        token: &str,
        folder_id: &str,
    ) -> Result<Vec<DriveFileMetadata>, String> {
        let mut all_files = Vec::new();
        let mut page_token: Option<String> = None;
        let mut seen_tokens = std::collections::HashSet::new();
        const MAX_PAGES: usize = 500;

        let query = format!("'{}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'", folder_id);
        let encoded_query = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();

        loop {
            let mut list_url = format!(
                "{}/drive/v3/files?q={}&pageSize=1000&fields=nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,trashed)",
                self.base_url, encoded_query
            );
            if let Some(ref pt) = page_token {
                let encoded_pt = url::form_urlencoded::byte_serialize(pt.as_bytes()).collect::<String>();
                list_url.push_str(&format!("&pageToken={encoded_pt}"));
            }

            let res = self
                .execute_with_auth(token, |tok| self.client.get(&list_url).bearer_auth(tok).send())
                .await?;

            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!("Error listando archivos de Google Drive (HTTP {status}): {err}"));
            }

            let list_data: FileListResponse = res
                .json()
                .await
                .map_err(|e| format!("Error parseando lista de archivos de Drive: {e}"))?;

            all_files.extend(list_data.files);

            match list_data.next_page_token {
                Some(next) if !next.trim().is_empty() => {
                    if seen_tokens.contains(&next) {
                        return Err(format!(
                            "Bucle infinito detectado en la paginación de Google Drive: token repetido '{next}'"
                        ));
                    }
                    if seen_tokens.len() >= MAX_PAGES {
                        return Err(format!(
                            "Límite máximo de páginas ({MAX_PAGES}) excedido durante la paginación de Google Drive"
                        ));
                    }
                    seen_tokens.insert(next.clone());
                    page_token = Some(next);
                }
                _ => break,
            }
        }

        Ok(all_files)
    }

    pub async fn upload_file(
        &self,
        token: &str,
        folder_id: &str,
        file_name: &str,
        content: &[u8],
        mtime_rfc3339: &str,
    ) -> Result<DriveFileMetadata, String> {
        let metadata = json!({
            "name": file_name,
            "parents": [folder_id],
            "modifiedTime": mtime_rfc3339,
        });

        let mime = mime_type_for_file(file_name);

        let (boundary, body) = build_multipart_related(&metadata.to_string(), mime, content);

        let upload_url = format!(
            "{}/files?uploadType=multipart&fields=id,name,mimeType,modifiedTime,md5Checksum,trashed",
            self.upload_url
        );
        let content_type = format!("multipart/related; boundary={boundary}");

        let res = self
            .execute_with_auth_idempotent(token, false, |tok| {
                self.client
                    .post(&upload_url)
                    .bearer_auth(tok)
                    .header("Content-Type", &content_type)
                    .body(body.clone())
                    .send()
            })
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error al subir '{file_name}' a Drive (HTTP {status}): {err}"));
        }

        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error decodificando metadatos de subida para '{file_name}': {e}"))?;

        Ok(meta)
    }

    pub async fn update_file(
        &self,
        token: &str,
        file_id: &str,
        file_name: &str,
        content: &[u8],
        mtime_rfc3339: &str,
    ) -> Result<DriveFileMetadata, String> {
        let metadata = json!({
            "name": file_name,
            "modifiedTime": mtime_rfc3339,
        });

        let mime = mime_type_for_file(file_name);

        let (boundary, body) = build_multipart_related(&metadata.to_string(), mime, content);

        let update_url = format!(
            "{}/files/{file_id}?uploadType=multipart&fields=id,name,mimeType,modifiedTime,md5Checksum,trashed",
            self.upload_url
        );
        let content_type = format!("multipart/related; boundary={boundary}");

        let res = self
            .execute_with_auth(token, |tok| {
                self.client
                    .patch(&update_url)
                    .bearer_auth(tok)
                    .header("Content-Type", &content_type)
                    .body(body.clone())
                    .send()
            })
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error en respuesta al actualizar '{file_name}' en Drive (HTTP {status}): {err}"));
        }

        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error decodificando metadatos tras actualizar '{file_name}': {e}"))?;

        Ok(meta)
    }

    pub async fn download_file(&self, token: &str, file_id: &str) -> Result<Vec<u8>, String> {
        let download_url = format!("{}/drive/v3/files/{file_id}?alt=media", self.base_url);

        let res = self
            .execute_with_auth(token, |tok| self.client.get(&download_url).bearer_auth(tok).send())
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error descargando archivo desde Drive (HTTP {status}): {err}"));
        }

        let bytes = res
            .bytes()
            .await
            .map_err(|e| format!("Error leyendo bytes de descarga: {e}"))?;

        Ok(bytes.to_vec())
    }

    pub async fn trash_file(&self, token: &str, file_id: &str) -> Result<(), String> {
        let trash_url = format!("{}/drive/v3/files/{file_id}", self.base_url);
        let body = json!({ "trashed": true });

        let res = self
            .execute_with_auth(token, |tok| {
                self.client.patch(&trash_url).bearer_auth(tok).json(&body).send()
            })
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error al enviar archivo a papelera de Drive (HTTP {status}): {err}"));
        }

        Ok(())
    }

    pub async fn untrash_file(&self, token: &str, file_id: &str) -> Result<(), String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Err("El identificador del archivo remoto está vacío".to_string());
        }
        let untrash_url = format!("{}/drive/v3/files/{clean_id}", self.base_url);
        let body = json!({ "trashed": false });

        let res = self
            .execute_with_auth(token, |tok| {
                self.client.patch(&untrash_url).bearer_auth(tok).json(&body).send()
            })
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error al restaurar archivo de papelera de Drive (HTTP {status}): {err}"));
        }

        Ok(())
    }

    pub async fn rename_file(
        &self,
        token: &str,
        file_id: &str,
        new_name: &str,
    ) -> Result<DriveFileMetadata, String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Err("El identificador del archivo remoto en Drive está vacío".to_string());
        }
        let rename_url = format!(
            "{}/drive/v3/files/{clean_id}?fields=id,name,mimeType,modifiedTime,md5Checksum,trashed",
            self.base_url
        );
        let body = json!({ "name": new_name });

        let res = self
            .execute_with_auth(token, |tok| {
                self.client.patch(&rename_url).bearer_auth(tok).json(&body).send()
            })
            .await?;

        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error al renombrar archivo en Drive (HTTP {status}): {err}"));
        }

        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error decodificando metadatos tras renombrar '{clean_id}': {e}"))?;

        Ok(meta)
    }

    pub async fn check_file_status(
        &self,
        token: &str,
        file_id: &str,
    ) -> Result<RemoteFileStatus, String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Err("El identificador del archivo remoto en Drive está vacío".to_string());
        }

        let url = format!(
            "{}/drive/v3/files/{clean_id}?fields=id,name,mimeType,modifiedTime,md5Checksum,trashed",
            self.base_url
        );

        let res = self
            .execute_with_auth(token, |tok| self.client.get(&url).bearer_auth(tok).send())
            .await?;

        if res.status() == reqwest::StatusCode::NOT_FOUND || res.status() == reqwest::StatusCode::GONE {
            return Ok(RemoteFileStatus::NotFound);
        }

        if res.status() == reqwest::StatusCode::FORBIDDEN {
            return Ok(RemoteFileStatus::Forbidden);
        }

        if !res.status().is_success() {
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error en respuesta al consultar archivo '{clean_id}' en Drive: {err}"));
        }

        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error parseando metadatos de '{clean_id}': {e}"))?;

        if meta.trashed.unwrap_or(false) {
            Ok(RemoteFileStatus::Trashed)
        } else {
            Ok(RemoteFileStatus::Active(meta))
        }
    }

    /// Solicita `count` IDs preasignados a Google Drive en lotes de hasta 1.000 por llamada.
    #[allow(dead_code)]
    pub async fn generate_ids(&self, token: &str, count: usize) -> Result<Vec<String>, String> {
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut all_ids = Vec::with_capacity(count);
        let mut remaining = count;

        while remaining > 0 {
            let batch = remaining.min(MAX_GENERATE_IDS_BATCH);
            let url = format!(
                "{}/drive/v3/files/generateIds?count={batch}&space=drive",
                self.base_url
            );
            let res = self
                .execute_with_auth(token, |tok| self.client.get(&url).bearer_auth(tok).send())
                .await?;
            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!("Error solicitando IDs preasignados a Drive (HTTP {status}): {err}"));
            }
            let parsed: GeneratedIdsResponse = res
                .json()
                .await
                .map_err(|e| format!("Error decodificando respuesta de generateIds: {e}"))?;
            if parsed.ids.len() != batch || parsed.ids.iter().any(|id| id.trim().is_empty()) {
                return Err(format!(
                    "Drive devolvió {} IDs inválidos o insuficientes (esperados {batch})",
                    parsed.ids.len()
                ));
            }
            all_ids.extend(parsed.ids);
            remaining -= batch;
        }

        Ok(all_ids)
    }

    /// Consulta directa por ID para recuperar el estado remoto con clasificación granular de 403 y 404.
    #[allow(dead_code)]
    pub async fn get_item_status_granular(
        &self,
        token: &str,
        file_id: &str,
    ) -> Result<RemoteItemStatus, String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Err("El identificador del recurso remoto está vacío".to_string());
        }
        let url = format!(
            "{}/drive/v3/files/{clean_id}?fields={FULL_ITEM_FIELDS}",
            self.base_url
        );
        let res = self
            .execute_with_auth(token, |tok| self.client.get(&url).bearer_auth(tok).send())
            .await?;

        let status = res.status();
        if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::GONE {
            return Ok(RemoteItemStatus::NotFound);
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let retry_after = res
                .headers()
                .get("Retry-After")
                .and_then(|h| h.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());
            return Ok(RemoteItemStatus::RateLimited {
                retry_after_secs: retry_after,
            });
        }
        if status == reqwest::StatusCode::FORBIDDEN {
            let retry_after = res
                .headers()
                .get("Retry-After")
                .and_then(|h| h.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());
            let body = res.text().await.unwrap_or_default();
            return Ok(classify_forbidden_response(&body, retry_after));
        }
        if !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            return Ok(RemoteItemStatus::Unknown(format!("HTTP {status}: {body}")));
        }

        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error parseando metadatos de '{clean_id}': {e}"))?;
        if meta.trashed.unwrap_or(false) {
            Ok(RemoteItemStatus::Trashed(meta))
        } else {
            Ok(RemoteItemStatus::Active(meta))
        }
    }

    /// Lista todos los hijos directos (archivos y subcarpetas activos) de una carpeta en Drive.
    #[allow(dead_code)]
    pub async fn list_children_in_folder(
        &self,
        token: &str,
        folder_id: &str,
    ) -> Result<Vec<DriveFileMetadata>, String> {
        let mut all_items = Vec::new();
        let mut page_token: Option<String> = None;
        let mut seen_tokens = HashSet::new();
        const MAX_PAGES: usize = 500;

        let query = format!("'{folder_id}' in parents and trashed = false");
        let encoded_query = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();

        loop {
            let mut list_url = format!(
                "{}/drive/v3/files?q={encoded_query}&pageSize=1000&fields=nextPageToken,files({FULL_ITEM_FIELDS})",
                self.base_url
            );
            if let Some(ref pt) = page_token {
                let encoded_pt = url::form_urlencoded::byte_serialize(pt.as_bytes()).collect::<String>();
                list_url.push_str(&format!("&pageToken={encoded_pt}"));
            }

            let res = self
                .execute_with_auth(token, |tok| self.client.get(&list_url).bearer_auth(tok).send())
                .await?;

            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!("Error listando hijos de carpeta en Drive (HTTP {status}): {err}"));
            }

            let list_data: FileListResponse = res
                .json()
                .await
                .map_err(|e| format!("Error parseando lista de hijos de Drive: {e}"))?;

            all_items.extend(list_data.files);

            match list_data.next_page_token {
                Some(next) if !next.trim().is_empty() => {
                    if !seen_tokens.insert(next.clone()) {
                        return Err(format!("Bucle infinito detectado en paginación de Drive: '{next}'"));
                    }
                    if seen_tokens.len() >= MAX_PAGES {
                        return Err(format!("Límite de páginas ({MAX_PAGES}) excedido en Drive"));
                    }
                    page_token = Some(next);
                }
                _ => break,
            }
        }

        Ok(all_items)
    }

    /// Busca únicamente carpetas raíz verificadas pertenecientes a esta cuenta.
    #[allow(dead_code)]
    pub async fn list_verified_root_folders(
        &self,
        token: &str,
        account_key: &str,
    ) -> Result<Vec<DriveFileMetadata>, String> {
        let query = format!(
            "mimeType = 'application/vnd.google-apps.folder' and trashed = false \
             and appProperties has {{ key='{APP_PROP_OWNER}' and value='{APP_PROP_OWNER_VALUE}' }} \
             and appProperties has {{ key='{APP_PROP_KIND}' and value='root' }} \
             and appProperties has {{ key='{APP_PROP_ACCT}' and value='{account_key}' }}"
        );
        let encoded_query = url::form_urlencoded::byte_serialize(query.as_bytes()).collect::<String>();
        let mut all_roots = Vec::new();
        let mut page_token: Option<String> = None;
        let mut seen_tokens: HashSet<String> = HashSet::new();
        const MAX_PAGES: usize = 200;

        loop {
            let mut url = format!(
                "{}/drive/v3/files?q={encoded_query}&spaces=drive&pageSize=100&fields=nextPageToken,files({FULL_ITEM_FIELDS})",
                self.base_url
            );
            if let Some(ref pt) = page_token {
                let encoded_pt = url::form_urlencoded::byte_serialize(pt.as_bytes()).collect::<String>();
                url.push_str(&format!("&pageToken={encoded_pt}"));
            }
            let res = self
                .execute_with_auth(token, |tok| self.client.get(&url).bearer_auth(tok).send())
                .await?;
            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!("Error buscando carpeta raíz verificada en Drive (HTTP {status}): {err}"));
            }
            let data: FileListResponse = res
                .json()
                .await
                .map_err(|e| format!("Error decodificando raíces verificadas: {e}"))?;
            all_roots.extend(data.files);

            match data.next_page_token {
                Some(next) if !next.trim().is_empty() => {
                    if !seen_tokens.insert(next.clone()) {
                        return Err(format!("Bucle infinito detectado paginando raíces de Drive: '{next}'"));
                    }
                    if seen_tokens.len() >= MAX_PAGES {
                        return Err(format!("Límite de páginas ({MAX_PAGES}) excedido listando raíces de Drive"));
                    }
                    page_token = Some(next);
                }
                _ => break,
            }
        }
        Ok(all_roots)
    }

    /// Crea una carpeta en Drive utilizando un ID preasignado obligatorio.
    #[allow(dead_code)]
    pub async fn create_folder_with_id(
        &self,
        token: &str,
        allocated_id: &str,
        parent_id: Option<&str>,
        name: &str,
        app_properties: HashMap<String, String>,
    ) -> Result<CreateOrConflict<DriveFileMetadata>, String> {
        let mut body = json!({
            "id": allocated_id,
            "name": name,
            "mimeType": "application/vnd.google-apps.folder",
            "appProperties": app_properties,
        });
        if let Some(pid) = parent_id {
            body["parents"] = json!([pid]);
        }

        let url = format!("{}/drive/v3/files?fields={FULL_ITEM_FIELDS}", self.base_url);
        let res = self
            .execute_with_auth_idempotent(token, false, |tok| {
                self.client.post(&url).bearer_auth(tok).json(&body).send()
            })
            .await?;

        if res.status() == reqwest::StatusCode::CONFLICT {
            return Ok(CreateOrConflict::ConflictAlreadyExists);
        }
        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error creando carpeta '{name}' en Drive (HTTP {status}): {err}"));
        }
        let meta: DriveFileMetadata = res
            .json()
            .await
            .map_err(|e| format!("Error decodificando carpeta creada '{name}': {e}"))?;
        Ok(CreateOrConflict::Created(meta))
    }

    /// Sube un archivo nuevo en Drive utilizando un ID preasignado obligatorio.
    #[allow(dead_code, clippy::too_many_arguments)]
    pub async fn upload_file_with_id(
        &self,
        token: &str,
        allocated_id: &str,
        parent_id: &str,
        file_name: &str,
        content: &[u8],
        mtime_rfc3339: &str,
        app_properties: HashMap<String, String>,
    ) -> Result<CreateOrConflict<DriveFileMetadata>, String> {
        const RESUMABLE_THRESHOLD_BYTES: usize = 4 * 1024 * 1024;
        if content.len() > RESUMABLE_THRESHOLD_BYTES {
            return self
                .upload_file_resumable_with_id(
                    token,
                    allocated_id,
                    parent_id,
                    file_name,
                    content,
                    mtime_rfc3339,
                    app_properties,
                )
                .await;
        }

        let metadata = json!({
            "id": allocated_id,
            "name": file_name,
            "parents": [parent_id],
            "modifiedTime": mtime_rfc3339,
            "appProperties": app_properties,
        });
        let mime = mime_type_for_file(file_name);

        let (boundary, body) = build_multipart_related(&metadata.to_string(), mime, content);

        let upload_url = format!(
            "{}/files?uploadType=multipart&fields={FULL_ITEM_FIELDS}",
            self.upload_url
        );
        let content_type = format!("multipart/related; boundary={boundary}");

        let max_403_retries = 3u32;
        for attempt in 0..=max_403_retries {
            let res = self
                .execute_with_auth_idempotent(token, false, |tok| {
                    self.client
                        .post(&upload_url)
                        .bearer_auth(tok)
                        .header("Content-Type", &content_type)
                        .body(body.clone())
                        .send()
                })
                .await?;

            if res.status() == reqwest::StatusCode::CONFLICT {
                return Ok(CreateOrConflict::ConflictAlreadyExists);
            }
            if res.status() == reqwest::StatusCode::FORBIDDEN {
                let retry_after = res
                    .headers()
                    .get("Retry-After")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok());
                let err_body = res.text().await.unwrap_or_default();
                match classify_forbidden_response(&err_body, retry_after) {
                    RemoteItemStatus::RateLimited { retry_after_secs } if attempt < max_403_retries => {
                        let delay_ms = retry_after_secs
                            .map(|s| (s * 1000).min(5000))
                            .unwrap_or(if cfg!(test) { 5 } else { 300 * (1 << attempt) });
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                    RemoteItemStatus::QuotaExceeded => {
                        return Err(format!(
                            "STORAGE_QUOTA_EXCEEDED: Sin espacio en Google Drive ({err_body})"
                        ));
                    }
                    _ => {
                        return Err(format!(
                            "Error al subir '{file_name}' con ID preasignado (HTTP 403 Forbidden): {err_body}"
                        ));
                    }
                }
            }
            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!("Error al subir '{file_name}' con ID preasignado (HTTP {status}): {err}"));
            }
            let meta: DriveFileMetadata = res
                .json()
                .await
                .map_err(|e| format!("Error decodificando metadatos tras subir '{file_name}': {e}"))?;
            return Ok(CreateOrConflict::Created(meta));
        }

        Err(format!("Error al subir '{file_name}': límite de reintentos 403 alcanzado"))
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_file_resumable_with_id(
        &self,
        token: &str,
        allocated_id: &str,
        parent_id: &str,
        file_name: &str,
        content: &[u8],
        mtime_rfc3339: &str,
        app_properties: HashMap<String, String>,
    ) -> Result<CreateOrConflict<DriveFileMetadata>, String> {
        let metadata = json!({
            "id": allocated_id,
            "name": file_name,
            "parents": [parent_id],
            "modifiedTime": mtime_rfc3339,
            "appProperties": app_properties,
        });
        let mime = mime_type_for_file(file_name);
        let init_url = format!(
            "{}/files?uploadType=resumable&fields={FULL_ITEM_FIELDS}",
            self.upload_url
        );

        let max_403_retries = 3u32;
        let mut session_uri: Option<String> = None;
        for attempt in 0..=max_403_retries {
            let res = self
                .execute_with_auth_idempotent(token, false, |tok| {
                    self.client
                        .post(&init_url)
                        .bearer_auth(tok)
                        .header("Content-Type", "application/json; charset=UTF-8")
                        .header("X-Upload-Content-Type", mime)
                        .header("X-Upload-Content-Length", content.len().to_string())
                        .json(&metadata)
                        .send()
                })
                .await?;

            if res.status() == reqwest::StatusCode::CONFLICT {
                return Ok(CreateOrConflict::ConflictAlreadyExists);
            }
            if res.status() == reqwest::StatusCode::FORBIDDEN {
                let retry_after = res
                    .headers()
                    .get("Retry-After")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok());
                let err_body = res.text().await.unwrap_or_default();
                match classify_forbidden_response(&err_body, retry_after) {
                    RemoteItemStatus::RateLimited { retry_after_secs } if attempt < max_403_retries => {
                        let delay_ms = retry_after_secs
                            .map(|s| (s * 1000).min(5000))
                            .unwrap_or(if cfg!(test) { 5 } else { 300 * (1 << attempt) });
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                    RemoteItemStatus::QuotaExceeded => {
                        return Err(format!(
                            "STORAGE_QUOTA_EXCEEDED: Sin espacio en Google Drive ({err_body})"
                        ));
                    }
                    _ => {
                        return Err(format!(
                            "Error iniciando subida resumable para '{file_name}' (HTTP 403 Forbidden): {err_body}"
                        ));
                    }
                }
            }
            if !res.status().is_success() {
                let status = res.status();
                let err = res.text().await.unwrap_or_default();
                return Err(format!(
                    "Error iniciando subida resumable para '{file_name}' (HTTP {status}): {err}"
                ));
            }
            session_uri = res
                .headers()
                .get("Location")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            break;
        }

        let session_uri = session_uri
            .ok_or_else(|| format!("Drive no devolvió cabecera Location para subida resumable de '{file_name}'"))?;

        for attempt in 0..=max_403_retries {
            let put_res = self
                .execute_with_auth_idempotent(token, false, |tok| {
                    self.client
                        .put(&session_uri)
                        .bearer_auth(tok)
                        .header("Content-Type", mime)
                        .body(content.to_vec())
                        .send()
                })
                .await?;

            if put_res.status() == reqwest::StatusCode::CONFLICT {
                return Ok(CreateOrConflict::ConflictAlreadyExists);
            }
            if put_res.status() == reqwest::StatusCode::FORBIDDEN {
                let retry_after = put_res
                    .headers()
                    .get("Retry-After")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok());
                let err_body = put_res.text().await.unwrap_or_default();
                match classify_forbidden_response(&err_body, retry_after) {
                    RemoteItemStatus::RateLimited { retry_after_secs } if attempt < max_403_retries => {
                        let delay_ms = retry_after_secs
                            .map(|s| (s * 1000).min(5000))
                            .unwrap_or(if cfg!(test) { 5 } else { 300 * (1 << attempt) });
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        continue;
                    }
                    RemoteItemStatus::QuotaExceeded => {
                        return Err(format!(
                            "STORAGE_QUOTA_EXCEEDED: Sin espacio en Google Drive ({err_body})"
                        ));
                    }
                    _ => {
                        return Err(format!(
                            "Error en PUT resumable de '{file_name}' (HTTP 403 Forbidden): {err_body}"
                        ));
                    }
                }
            }
            if !put_res.status().is_success() {
                let status = put_res.status();
                let err = put_res.text().await.unwrap_or_default();
                return Err(format!(
                    "Error completando subida resumable de '{file_name}' (HTTP {status}): {err}"
                ));
            }
            let meta: DriveFileMetadata = put_res
                .json()
                .await
                .map_err(|e| format!("Error decodificando metadatos resumables de '{file_name}': {e}"))?;
            return Ok(CreateOrConflict::Created(meta));
        }

        Err(format!("Error en subida resumable de '{file_name}': límite de reintentos 403 alcanzado"))
    }

    #[allow(dead_code)]
    pub async fn patch_app_properties(
        &self,
        token: &str,
        item_id: &str,
        app_properties: HashMap<String, String>,
    ) -> Result<DriveFileMetadata, String> {
        let url = format!(
            "{}/drive/v3/files/{item_id}?fields={FULL_ITEM_FIELDS}",
            self.base_url
        );
        let body = json!({ "appProperties": app_properties });
        let res = self
            .execute_with_auth(token, |tok| self.client.patch(&url).bearer_auth(tok).json(&body).send())
            .await?;
        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error actualizando appProperties de '{item_id}' (HTTP {status}): {err}"));
        }
        res.json()
            .await
            .map_err(|e| format!("Error decodificando respuesta de patch_app_properties: {e}"))
    }

    #[allow(dead_code)]
    pub async fn move_or_rename_item(
        &self,
        token: &str,
        item_id: &str,
        new_name: Option<&str>,
        add_parent_id: Option<&str>,
        remove_parent_id: Option<&str>,
    ) -> Result<DriveFileMetadata, String> {
        let mut query_parts = vec![format!("fields={FULL_ITEM_FIELDS}")];
        if let Some(add) = add_parent_id {
            let enc = url::form_urlencoded::byte_serialize(add.as_bytes()).collect::<String>();
            query_parts.push(format!("addParents={enc}"));
        }
        if let Some(rem) = remove_parent_id {
            let enc = url::form_urlencoded::byte_serialize(rem.as_bytes()).collect::<String>();
            query_parts.push(format!("removeParents={enc}"));
        }
        let url = format!("{}/drive/v3/files/{item_id}?{}", self.base_url, query_parts.join("&"));
        let body = match new_name {
            Some(name) => json!({ "name": name }),
            None => json!({}),
        };
        let res = self
            .execute_with_auth(token, |tok| self.client.patch(&url).bearer_auth(tok).json(&body).send())
            .await?;
        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error moviendo/renombrando '{item_id}' en Drive (HTTP {status}): {err}"));
        }
        res.json()
            .await
            .map_err(|e| format!("Error decodificando respuesta de move_or_rename_item: {e}"))
    }

    #[allow(dead_code)]
    pub async fn trash_item_returning_meta(
        &self,
        token: &str,
        item_id: &str,
    ) -> Result<DriveFileMetadata, String> {
        let url = format!(
            "{}/drive/v3/files/{item_id}?fields={FULL_ITEM_FIELDS}",
            self.base_url
        );
        let body = json!({ "trashed": true });
        let res = self
            .execute_with_auth(token, |tok| self.client.patch(&url).bearer_auth(tok).json(&body).send())
            .await?;
        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error enviando '{item_id}' a papelera de Drive (HTTP {status}): {err}"));
        }
        res.json()
            .await
            .map_err(|e| format!("Error decodificando metadatos de papelera para '{item_id}': {e}"))
    }

    #[allow(dead_code)]
    pub async fn untrash_item_returning_meta(
        &self,
        token: &str,
        item_id: &str,
    ) -> Result<DriveFileMetadata, String> {
        let url = format!(
            "{}/drive/v3/files/{item_id}?fields={FULL_ITEM_FIELDS}",
            self.base_url
        );
        let body = json!({ "trashed": false });
        let res = self
            .execute_with_auth(token, |tok| self.client.patch(&url).bearer_auth(tok).json(&body).send())
            .await?;
        if !res.status().is_success() {
            let status = res.status();
            let err = res.text().await.unwrap_or_default();
            return Err(format!("Error restaurando '{item_id}' de papelera de Drive (HTTP {status}): {err}"));
        }
        res.json()
            .await
            .map_err(|e| format!("Error decodificando metadatos al restaurar '{item_id}': {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn_mock_server<F>(handler: F) -> (String, std::thread::JoinHandle<()>)
    where
        F: FnOnce(tiny_http::Server) + Send + 'static,
    {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server
            .server_addr()
            .to_ip()
            .unwrap()
            .port();
        let base_url = format!("http://127.0.0.1:{port}");
        let handle = std::thread::spawn(move || {
            handler(server);
        });
        (base_url, handle)
    }

    #[test]
    fn test_file_list_response_with_pagination() {
        let json_raw = r#"{
            "nextPageToken": "token_page_2_xyz",
            "files": [
                {
                    "id": "file_1_id",
                    "name": "nota1.md",
                    "mimeType": "text/markdown",
                    "modifiedTime": "2026-10-27T10:00:00.000Z",
                    "md5Checksum": "c4ca4238a0b923820dcc509a6f75849b",
                    "trashed": false
                }
            ]
        }"#;

        let parsed: Result<FileListResponse, _> = serde_json::from_str(json_raw);
        assert!(parsed.is_ok());
        let response = parsed.unwrap();
        assert_eq!(response.next_page_token.as_deref(), Some("token_page_2_xyz"));
        assert_eq!(response.files.len(), 1);
        let f = &response.files[0];
        assert_eq!(f.id, "file_1_id");
        assert_eq!(f.name, "nota1.md");
        assert_eq!(f.mime_type.as_deref(), Some("text/markdown"));
        assert_eq!(f.modified_time.as_deref(), Some("2026-10-27T10:00:00.000Z"));
        assert_eq!(f.md5_checksum.as_deref(), Some("c4ca4238a0b923820dcc509a6f75849b"));
        assert_eq!(f.trashed, Some(false));
    }

    #[test]
    fn test_file_list_response_final_page_no_token() {
        let json_raw = r#"{
            "files": [
                {
                    "id": "file_last_id",
                    "name": "nota_final.txt",
                    "mimeType": "text/plain"
                }
            ]
        }"#;

        let parsed: Result<FileListResponse, _> = serde_json::from_str(json_raw);
        assert!(parsed.is_ok());
        let response = parsed.unwrap();
        assert_eq!(response.next_page_token, None);
        assert_eq!(response.files.len(), 1);
        assert_eq!(response.files[0].name, "nota_final.txt");
    }

    #[tokio::test]
    async fn test_mock_pagination_multiple_pages() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Petición 1: devuelve página 1 con nextPageToken="token_p2"
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let url = req.url().to_string();
                assert!(!url.contains("pageToken"));
                let body = r#"{"nextPageToken":"token_p2","files":[{"id":"1","name":"file1.txt"}]}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
            // Petición 2: devuelve página 2 final sin nextPageToken
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let url = req.url().to_string();
                assert!(url.contains("pageToken=token_p2"));
                let body = r#"{"files":[{"id":"2","name":"file2.txt"}]}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let files = client.list_files_in_folder("dummy_token", "folder_123").await.unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].name, "file1.txt");
        assert_eq!(files[1].name, "file2.txt");

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_pagination_intermediate_error() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Petición 1: éxito con token
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"nextPageToken":"token_err","files":[{"id":"1","name":"file1.txt"}]}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
            // Petición 2: error HTTP 500 (responde también a reintentos transitorios)
            while let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(500)) {
                let response = tiny_http::Response::from_string("Google Drive Internal Error")
                    .with_status_code(500);
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let result = client.list_files_in_folder("dummy_token", "folder_123").await;
        assert!(result.is_err());
        let err_msg = result.unwrap_err();
        assert!(err_msg.contains("Error listando archivos de Google Drive"));

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_pagination_infinite_loop_prevention() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Petición 1: devuelve token "stuck_token"
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"nextPageToken":"stuck_token","files":[{"id":"1","name":"file1.txt"}]}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
            // Petición 2: el servidor vuelve a devolver el mismo "stuck_token"
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"nextPageToken":"stuck_token","files":[{"id":"2","name":"file2.txt"}]}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let result = client.list_files_in_folder("dummy_token", "folder_123").await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Bucle infinito detectado"));

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_check_file_status_trashed() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"id":"f_trashed","name":"borrado.md","trashed":true}"#;
                let response = tiny_http::Response::from_string(body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let status = client.check_file_status("dummy_token", "f_trashed").await.unwrap();
        assert_eq!(status, RemoteFileStatus::Trashed);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_check_file_status_not_found_404() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let response = tiny_http::Response::from_string("File not found").with_status_code(404);
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let status = client.check_file_status("dummy_token", "f_nonexistent").await.unwrap();
        assert_eq!(status, RemoteFileStatus::NotFound);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_check_file_status_gone_410() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let response = tiny_http::Response::from_string("Resource permanently gone").with_status_code(410);
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let status = client.check_file_status("dummy_token", "f_gone").await.unwrap();
        assert_eq!(status, RemoteFileStatus::NotFound);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_check_file_status_500_is_error_not_deletion() {
        let (base_url, handle) = spawn_mock_server(|server| {
            while let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(500)) {
                let response = tiny_http::Response::from_string("Server Error 500").with_status_code(500);
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let result = client.check_file_status("dummy_token", "f_err").await;
        // ¡REGLA CRÍTICA!: Debe ser Err, NUNCA Ok(NotFound) ni Ok(Trashed)
        assert!(result.is_err());
        let err_text = result.unwrap_err();
        assert!(err_text.contains("Error en respuesta al consultar archivo"));

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_check_file_status_empty_id_rejected() {
        let client = DriveClient::new_with_base_url("http://127.0.0.1:9999".to_string()).unwrap();
        let result = client.check_file_status("dummy_token", "   ").await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("está vacío"));
    }

    // ==========================================
    // PRUEBAS DE REGRESIÓN GD-006 (HTTP 401 & REFRESH)
    // ==========================================

    use super::super::auth::TokenRefreshError;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Clone)]
    struct MockTokenProvider {
        current_token: Arc<tokio::sync::Mutex<String>>,
        refresh_calls: Arc<AtomicUsize>,
        error_to_return: Option<TokenRefreshError>,
    }

    impl TokenProvider for MockTokenProvider {
        fn get_token(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>> {
            let tok_arc = self.current_token.clone();
            Box::pin(async move {
                let tok = tok_arc.lock().await;
                Ok(tok.clone())
            })
        }

        fn refresh_token(&self, failed_token: &str) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, TokenRefreshError>> + Send + '_>> {
            let calls = self.refresh_calls.clone();
            let tok_arc = self.current_token.clone();
            let err_opt = self.error_to_return.clone();
            let failed = failed_token.to_string();
            Box::pin(async move {
                let mut tok = tok_arc.lock().await;
                // Doble comprobación: si otro hilo ya renovó el token, retornar de inmediato
                if *tok != failed {
                    return Ok(tok.clone());
                }
                calls.fetch_add(1, Ordering::SeqCst);
                if let Some(err) = err_opt {
                    return Err(err);
                }
                *tok = "valid_renewed_token".to_string();
                Ok("valid_renewed_token".to_string())
            })
        }
    }

    #[tokio::test]
    async fn test_mock_401_retry_succeeds_with_renewed_token() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Intento 1: token viejo -> devuelve 401
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let auth_header = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("authorization"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                assert_eq!(auth_header, "Bearer initial_expired_token");
                let response = tiny_http::Response::from_string(r#"{"error":{"code":401,"message":"Invalid Credentials"}}"#)
                    .with_status_code(401);
                let _ = req.respond(response);
            }
            // Intento 2: token renovado -> devuelve 200 OK
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let auth_header = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("authorization"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                assert_eq!(auth_header, "Bearer valid_renewed_token");
                let response = tiny_http::Response::from_string("Contenido descargado con éxito");
                let _ = req.respond(response);
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("initial_expired_token".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: None,
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        // Al pasar "" utiliza el token del provider
        let bytes = client.download_file("", "file_test_401").await.unwrap();
        assert_eq!(bytes, b"Contenido descargado con \xc3\xa9xito");
        // Debe haberse renovado exactamente una sola vez
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_401_second_attempt_also_401_fails_without_infinite_loop() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Intento 1: 401
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Unauthorized 1").with_status_code(401));
            }
            // Intento 2 (reintento con token renovado): también 401
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Unauthorized 2").with_status_code(401));
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("initial_token".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: None,
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        let result = client.download_file("", "file_persistent_401").await;
        // Debe fallar con error
        assert!(result.is_err());
        // Se debe haber reintentado solo 1 vez (1 llamada de refresh)
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_401_refresh_network_error_propagates() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Unauthorized").with_status_code(401));
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("tok".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: Some(TokenRefreshError::Network("DNS lookup failed".to_string())),
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        let result = client.download_file("", "file_net_err").await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("DNS lookup failed"));
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_401_refresh_invalid_grant_propagates() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Unauthorized").with_status_code(401));
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("tok".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: Some(TokenRefreshError::InvalidGrant("Token revoked by user".to_string())),
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        let result = client.download_file("", "file_invalid_grant").await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("invalid_grant"));
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_non_401_error_is_not_retried() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Servidor devuelve 500
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Internal Google Error").with_status_code(500));
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("tok".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: None,
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        let result = client.download_file("", "file_500").await;
        assert!(result.is_err());
        // NO debe haber llamado a refresh para un error 500
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 0);

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_concurrent_401_shared_refresh_and_subsequent_token_reuse() {
        use std::sync::atomic::AtomicUsize;

        let expired_reqs = Arc::new(AtomicUsize::new(0));
        let renewed_reqs = Arc::new(AtomicUsize::new(0));

        let exp_clone = expired_reqs.clone();
        let ren_clone = renewed_reqs.clone();

        let (base_url, handle) = spawn_mock_server(move |server| {
            // Manejamos un total de 5 peticiones:
            // 2 iniciales que recibirán 401
            // 2 reintentos con token renovado -> 200 OK
            // 1 subsiguiente con token renovado -> 200 OK
            for _ in 0..5 {
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                    let auth_header = req
                        .headers()
                        .iter()
                        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("authorization"))
                        .map(|h| h.value.as_str().to_string())
                        .unwrap_or_default();

                    if auth_header == "Bearer initial_expired_token" {
                        exp_clone.fetch_add(1, Ordering::SeqCst);
                        let response = tiny_http::Response::from_string(r#"{"error":{"code":401}}"#)
                            .with_status_code(401);
                        let _ = req.respond(response);
                    } else if auth_header == "Bearer valid_renewed_token" {
                        ren_clone.fetch_add(1, Ordering::SeqCst);
                        let response = tiny_http::Response::from_string("OK Content");
                        let _ = req.respond(response);
                    } else {
                        let response = tiny_http::Response::from_string("Bad Token").with_status_code(403);
                        let _ = req.respond(response);
                    }
                }
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("initial_expired_token".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: None,
        });

        let client = Arc::new(DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap());

        // 1. Dos peticiones concurrentes que fallan simultáneamente con 401
        let c1 = client.clone();
        let c2 = client.clone();

        let (res1, res2) = tokio::join!(
            tokio::spawn(async move { c1.download_file("", "file_A").await }),
            tokio::spawn(async move { c2.download_file("", "file_B").await })
        );

        let data1 = res1.unwrap().expect("Petición concurrente 1 debe recuperarse tras renovación");
        let data2 = res2.unwrap().expect("Petición concurrente 2 debe recuperarse tras renovación");

        assert_eq!(data1, b"OK Content");
        assert_eq!(data2, b"OK Content");

        // Regla GD-006: A pesar de que dos peticiones recibieron 401 simultáneamente,
        // la renovación compartida debe haberse ejecutado EXACTAMENTE una sola vez
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        // 2. Petición subsiguiente: debe reutilizar directamente el token renovado sin 401 ni nuevo refresh
        let res3 = client.download_file("", "file_C").await;
        let data3 = res3.expect("Petición subsiguiente debe reutilizar token renovado");
        assert_eq!(data3, b"OK Content");

        // El número de renovaciones debe permanecer en 1
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 1);

        // Verificamos los contadores del servidor HTTP
        assert_eq!(expired_reqs.load(Ordering::SeqCst), 2, "Hubo exactamente 2 llamadas con token expirado");
        assert_eq!(renewed_reqs.load(Ordering::SeqCst), 3, "Hubo exactamente 3 llamadas con token renovado");

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_upload_file_endpoint_and_body() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(mut req)) = server.recv_timeout(Duration::from_secs(5)) {
                let url = req.url().to_string();
                assert!(url.starts_with("/upload/drive/v3/files"), "URL debe contener prefijo /upload/drive/v3/files: {url}");
                assert!(url.contains("uploadType=multipart"));
                assert_eq!(req.method().as_str(), "POST");

                let content_type = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("content-type"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                assert!(content_type.starts_with("multipart/related; boundary="));

                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).unwrap();
                let body_str = String::from_utf8_lossy(&body);
                assert!(body_str.contains("nueva_nota.txt"));
                assert!(body_str.contains("parent_folder_123"));
                assert!(body_str.contains("Contenido de prueba nuevo"));

                let response_body = r#"{
                    "id": "new_drive_id_123",
                    "name": "nueva_nota.txt",
                    "mimeType": "text/plain; charset=utf-8",
                    "modifiedTime": "2026-10-28T12:00:00.000Z",
                    "md5Checksum": "abc123md5",
                    "trashed": false
                }"#;
                let response = tiny_http::Response::from_string(response_body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let meta = client
            .upload_file(
                "token_123",
                "parent_folder_123",
                "nueva_nota.txt",
                b"Contenido de prueba nuevo",
                "2026-10-28T12:00:00Z",
            )
            .await
            .expect("upload_file debe completarse exitosamente");

        assert_eq!(meta.id, "new_drive_id_123");
        assert_eq!(meta.name, "nueva_nota.txt");
        assert_eq!(meta.md5_checksum.as_deref(), Some("abc123md5"));

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_update_file_endpoint_and_body() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(mut req)) = server.recv_timeout(Duration::from_secs(5)) {
                let url = req.url().to_string();
                assert!(url.starts_with("/upload/drive/v3/files/existing_id_999"), "URL debe contener /upload/drive/v3/files/existing_id_999: {url}");
                assert!(url.contains("uploadType=multipart"));
                assert_eq!(req.method().as_str(), "PATCH");

                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).unwrap();
                let body_str = String::from_utf8_lossy(&body);
                assert!(body_str.contains("nota_editada.md"));
                assert!(body_str.contains("Contenido editado"));

                let response_body = r#"{
                    "id": "existing_id_999",
                    "name": "nota_editada.md",
                    "mimeType": "text/markdown; charset=utf-8",
                    "modifiedTime": "2026-10-28T13:00:00.000Z",
                    "md5Checksum": "def456md5",
                    "trashed": false
                }"#;
                let response = tiny_http::Response::from_string(response_body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let meta = client
            .update_file(
                "token_123",
                "existing_id_999",
                "nota_editada.md",
                b"Contenido editado",
                "2026-10-28T13:00:00Z",
            )
            .await
            .expect("update_file debe completarse exitosamente");

        assert_eq!(meta.id, "existing_id_999");
        assert_eq!(meta.name, "nota_editada.md");
        assert_eq!(meta.md5_checksum.as_deref(), Some("def456md5"));

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_503_retry_succeeds_on_second_attempt() {
        use std::sync::atomic::AtomicUsize;

        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_clone = attempts.clone();

        let (base_url, handle) = spawn_mock_server(move |server| {
            for _ in 0..2 {
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                    let count = attempts_clone.fetch_add(1, Ordering::SeqCst);
                    if count == 0 {
                        // Primer intento: error temporal 503 con Retry-After: 0
                        let response = tiny_http::Response::from_string("Service Unavailable")
                            .with_status_code(503)
                            .with_header(tiny_http::Header::from_bytes(&b"Retry-After"[..], &b"0"[..]).unwrap());
                        let _ = req.respond(response);
                    } else {
                        // Segundo intento: 200 OK
                        let response = tiny_http::Response::from_string("Exito tras reintento");
                        let _ = req.respond(response);
                    }
                }
            }
        });

        let provider = Arc::new(MockTokenProvider {
            current_token: Arc::new(tokio::sync::Mutex::new("tok".to_string())),
            refresh_calls: Arc::new(AtomicUsize::new(0)),
            error_to_return: None,
        });

        let client = DriveClient::new_with_provider_and_base_url(provider.clone(), base_url).unwrap();
        let result = client.download_file("", "file_503_retry").await;
        assert!(result.is_ok(), "Debe recuperarse exitosamente en el segundo intento");
        assert_eq!(result.unwrap(), b"Exito tras reintento");
        assert_eq!(attempts.load(Ordering::SeqCst), 2, "Debe haber realizado exactamente 2 intentos");
        assert_eq!(provider.refresh_calls.load(Ordering::SeqCst), 0, "No debe renovar token para errores 503");

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_rename_file_endpoint_and_body() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                assert_eq!(req.method().as_str(), "PATCH");
                assert!(req.url().contains("/drive/v3/files/file_to_rename"));
                let response_body = r#"{
                    "id": "file_to_rename",
                    "name": "nuevo_nombre.txt",
                    "trashed": false
                }"#;
                let response = tiny_http::Response::from_string(response_body)
                    .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
                let _ = req.respond(response);
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let meta = client
            .rename_file("token_123", "file_to_rename", "nuevo_nombre.txt")
            .await
            .expect("rename_file debe completarse exitosamente");

        assert_eq!(meta.id, "file_to_rename");
        assert_eq!(meta.name, "nuevo_nombre.txt");

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_generate_ids_batches_over_1000() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // Lote 1: 1000 IDs
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                assert!(req.url().contains("count=1000"));
                let ids: Vec<String> = (0..1000).map(|i| format!("id_a_{i}")).collect();
                let body = serde_json::json!({ "ids": ids }).to_string();
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
            // Lote 2: 250 IDs
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                assert!(req.url().contains("count=250"));
                let ids: Vec<String> = (0..250).map(|i| format!("id_b_{i}")).collect();
                let body = serde_json::json!({ "ids": ids }).to_string();
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let ids = client.generate_ids("tok", 1250).await.unwrap();
        assert_eq!(ids.len(), 1250);
        assert_eq!(ids[0], "id_a_0");
        assert_eq!(ids[1000], "id_b_0");
        assert_eq!(ids[1249], "id_b_249");

        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_generate_ids_short_response_fails_closed() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = serde_json::json!({ "ids": ["only_one"] }).to_string();
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
        });
        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let res = client.generate_ids("tok", 3).await;
        assert!(res.is_err());
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_get_item_status_granular_403_and_404() {
        let (base_url, handle) = spawn_mock_server(|server| {
            let responses = [
                (403, r#"{"error":{"errors":[{"reason":"userRateLimitExceeded","message":"Rate limit"}]}}"#, Some("7")),
                (403, r#"{"error":{"errors":[{"reason":"storageQuotaExceeded","message":"Quota full"}]}}"#, None),
                (403, r#"{"error":{"errors":[{"reason":"insufficientFilePermissions","message":"No access"}]}}"#, None),
                (403, r#"{"error":{"errors":[{"reason":"abuse","message":"Abuse flag"}]}}"#, None),
                (404, "Not found", None),
                (200, r#"{"id":"f1","name":"n.md","trashed":true}"#, None),
            ];
            for (code, body, retry_after) in responses {
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                    let mut resp = tiny_http::Response::from_string(body).with_status_code(code);
                    if let Some(ra) = retry_after {
                        resp = resp.with_header(tiny_http::Header::from_bytes(&b"Retry-After"[..], ra.as_bytes()).unwrap());
                    }
                    let _ = req.respond(resp);
                }
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        assert_eq!(
            client.get_item_status_granular("tok", "id1").await.unwrap(),
            RemoteItemStatus::RateLimited { retry_after_secs: Some(7) }
        );
        assert_eq!(
            client.get_item_status_granular("tok", "id2").await.unwrap(),
            RemoteItemStatus::QuotaExceeded
        );
        assert_eq!(
            client.get_item_status_granular("tok", "id3").await.unwrap(),
            RemoteItemStatus::AccessLost { reason: "insufficientFilePermissions".to_string() }
        );
        assert_eq!(
            client.get_item_status_granular("tok", "id4").await.unwrap(),
            RemoteItemStatus::Restricted { reason: "abuse".to_string(), message: "Abuse flag".to_string() }
        );
        assert_eq!(
            client.get_item_status_granular("tok", "id5").await.unwrap(),
            RemoteItemStatus::NotFound
        );
        assert!(matches!(
            client.get_item_status_granular("tok", "id6").await.unwrap(),
            RemoteItemStatus::Trashed(_)
        ));
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_create_folder_and_upload_with_id_409_conflict() {
        let (base_url, handle) = spawn_mock_server(|server| {
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Already exists").with_status_code(409));
            }
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let _ = req.respond(tiny_http::Response::from_string("Already exists").with_status_code(409));
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let props = HashMap::new();
        assert_eq!(
            client.create_folder_with_id("tok", "pre_1", Some("root_1"), "Trabajo", props.clone()).await.unwrap(),
            CreateOrConflict::ConflictAlreadyExists
        );
        assert_eq!(
            client.upload_file_with_id("tok", "pre_2", "root_1", "a.md", b"hola", "2026-12-09T00:00:00Z", props).await.unwrap(),
            CreateOrConflict::ConflictAlreadyExists
        );
        let _ = handle.join();
    }

    #[tokio::test]
    async fn test_mock_list_children_move_and_trash_returning_meta() {
        let (base_url, handle) = spawn_mock_server(|server| {
            // list_children_in_folder
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"files":[
                    {"id":"sub_1","name":"Carpeta","mimeType":"application/vnd.google-apps.folder","parents":["root_1"]},
                    {"id":"note_1","name":"nota.md","mimeType":"text/markdown","parents":["root_1"],"md5Checksum":"abc"}
                ]}"#;
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
            // move_or_rename_item
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let url = req.url().to_string();
                assert!(url.contains("addParents=dest_p"));
                assert!(url.contains("removeParents=src_p"));
                let body = r#"{"id":"note_1","name":"renombrada.md","parents":["dest_p"]}"#;
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
            // trash_item_returning_meta
            if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
                let body = r#"{"id":"note_1","name":"renombrada.md","trashed":true,"md5Checksum":"abc","headRevisionId":"rev_1"}"#;
                let _ = req.respond(tiny_http::Response::from_string(body));
            }
        });

        let client = DriveClient::new_with_base_url(base_url).unwrap();
        let children = client.list_children_in_folder("tok", "root_1").await.unwrap();
        assert_eq!(children.len(), 2);
        let moved = client.move_or_rename_item("tok", "note_1", Some("renombrada.md"), Some("dest_p"), Some("src_p")).await.unwrap();
        assert_eq!(moved.name, "renombrada.md");
        let trashed = client.trash_item_returning_meta("tok", "note_1").await.unwrap();
        assert_eq!(trashed.trashed, Some(true));
        assert_eq!(trashed.head_revision_id.as_deref(), Some("rev_1"));
        let _ = handle.join();
    }

    #[test]
    fn test_verify_remote_ownership_multifactor_and_protocols() {
        let mut folder_props: HashMap<String, String> = HashMap::new();
        folder_props.insert(APP_PROP_OWNER.into(), APP_PROP_OWNER_VALUE.into());
        folder_props.insert(APP_PROP_KIND.into(), "folder".into());
        folder_props.insert(APP_PROP_ID.into(), "folder_lyra_1".into());
        folder_props.insert(APP_PROP_ACCT.into(), "acct_a".into());
        folder_props.insert(APP_PROP_PROTO.into(), "3".into());

        let mut note_props: HashMap<String, String> = HashMap::new();
        note_props.insert(APP_PROP_OWNER.into(), APP_PROP_OWNER_VALUE.into());
        note_props.insert(APP_PROP_KIND.into(), "note".into());
        note_props.insert(APP_PROP_ID.into(), "note_lyra_1".into());
        note_props.insert(APP_PROP_ACCT.into(), "acct_a".into());
        note_props.insert(APP_PROP_PROTO.into(), "3".into());
        note_props.insert(APP_PROP_MIN_R.into(), "3".into());
        note_props.insert(APP_PROP_MIN_W.into(), "3".into());

        let folder = DriveFileMetadata {
            id: "d_folder_1".into(),
            name: "Trabajo".into(),
            mime_type: Some("application/vnd.google-apps.folder".into()),
            parents: Some(vec!["d_root".into()]),
            app_properties: Some(folder_props),
            ..Default::default()
        };
        let note = DriveFileMetadata {
            id: "d_note_1".into(),
            name: "nota.md".into(),
            mime_type: Some("text/markdown".into()),
            parents: Some(vec!["d_folder_1".into()]),
            app_properties: Some(note_props.clone()),
            ..Default::default()
        };
        let mut items = HashMap::new();
        items.insert("d_folder_1".into(), folder);

        // 1. Válido con todos los factores
        assert_eq!(
            verify_remote_ownership(&note, "acct_a", ResourceKind::Note, Some("note_lyra_1"), Some("d_note_1"), Some("d_root"), &items).unwrap(),
            ProtocolCompatibility::Compatible
        );

        // 2. Otra cuenta -> rechazado aunque tenga lyra_owner="lyra"
        assert_eq!(
            verify_remote_ownership(&note, "acct_b", ResourceKind::Note, Some("note_lyra_1"), Some("d_note_1"), Some("d_root"), &items).unwrap_err(),
            OwnershipVerificationError::AccountMismatch
        );

        // 3. Parent externo -> rechazado
        let mut orphan = note.clone();
        orphan.parents = Some(vec!["external_folder".into()]);
        assert!(matches!(
            verify_remote_ownership(&orphan, "acct_a", ResourceKind::Note, Some("note_lyra_1"), Some("d_note_1"), Some("d_root"), &items),
            Err(OwnershipVerificationError::InvalidParentHierarchy(_))
        ));

        // 4. Protocolo min_w > 3 -> ReadOnlyIncompatible
        let mut ro_note = note.clone();
        ro_note.app_properties.as_mut().unwrap().insert(APP_PROP_MIN_W.into(), "4".into());
        assert_eq!(
            verify_remote_ownership(&ro_note, "acct_a", ResourceKind::Note, None, None, Some("d_root"), &items).unwrap(),
            ProtocolCompatibility::ReadOnlyIncompatible { min_writer: 4 }
        );

        // 5. Protocolo min_r > 3 -> ProtocolUnsupported (rechazado en cerrado)
        let mut unsup_note = note.clone();
        unsup_note.app_properties.as_mut().unwrap().insert(APP_PROP_MIN_R.into(), "4".into());
        assert!(matches!(
            verify_remote_ownership(&unsup_note, "acct_a", ResourceKind::Note, None, None, Some("d_root"), &items),
            Err(OwnershipVerificationError::ProtocolUnsupported(_))
        ));
    }

    #[test]
    fn multipart_boundary_is_random_128_bit_hex_and_differs_between_requests() {
        let (b1, body1) = build_multipart_related("{}", "text/markdown", b"hola");
        let (b2, body2) = build_multipart_related("{}", "text/markdown", b"hola");
        assert_ne!(b1, b2, "dos peticiones no deben compartir boundary");
        assert_ne!(body1, body2);
        for b in [&b1, &b2] {
            let hex = b.strip_prefix("lyra-").expect("prefijo esperado");
            assert_eq!(hex.len(), 32);
            assert!(hex.chars().all(|c| c.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn multipart_payload_survives_content_that_looks_like_boundaries() {
        let content = b"intro\r\n-------LyraMultipartBoundary7MA4YWxkTrZu0gW\r\n--lyra-0\r\n-------LyraMultipartBoundary7MA4YWxkTrZu0gW--\r\nfin";
        let metadata = r#"{"name":"nota.md"}"#;
        let (boundary, body) = build_multipart_related(metadata, "text/markdown", content);
        let delimiter = format!("--{boundary}");
        let delimiter_count = body
            .windows(delimiter.len())
            .filter(|w| *w == delimiter.as_bytes())
            .count();
        assert_eq!(delimiter_count, 3, "solo inicio, separador y cierre");
        let separator = format!("\r\n{delimiter}\r\nContent-Type: text/markdown\r\n\r\n");
        let start = body
            .windows(separator.len())
            .position(|w| w == separator.as_bytes())
            .expect("separador de contenido")
            + separator.len();
        let end_marker = format!("\r\n{delimiter}--\r\n");
        assert!(body.ends_with(end_marker.as_bytes()));
        let end = body.len() - end_marker.len();
        assert_eq!(&body[start..end], content.as_slice(), "el contenido debe viajar intacto");
    }

    #[test]
    fn multipart_regenerates_boundary_when_it_collides_with_content() {
        let content = b"antes --colision-1 despues";
        let mut candidates = vec!["colision-1".to_string(), "limpio-2".to_string()].into_iter();
        let (boundary, body) =
            build_multipart_related_with("{}", "text/plain", content, || candidates.next().unwrap());
        assert_eq!(boundary, "limpio-2");
        assert!(!contains_subslice(&body[..body.len()], b"--colision-1\r\n"));
    }
}
