use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const LYRA_PREFERENCES_BACKUP_FILE: &str = ".lyra_preferences.json";
pub const LYRA_PREFERENCES_BACKUP_LYRA_ID: &str = "lyra_preferences_v1";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthTokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: i64,
    pub token_type: String,
}

impl std::fmt::Debug for OAuthTokens {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("OAuthTokens")
            .field("access_token", &"[redacted]")
            .field("refresh_token", &self.refresh_token.as_ref().map(|_| "[redacted]"))
            .field("expires_at", &self.expires_at)
            .field("token_type", &self.token_type)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserProfile {
    #[serde(default)]
    pub sub: Option<String>,
    pub email: String,
    pub name: Option<String>,
    pub picture: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredAuthState {
    pub tokens: OAuthTokens,
    pub user: UserProfile,
    #[serde(default = "default_auto_sync")]
    pub auto_sync_enabled: bool,
}

fn default_auto_sync() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncStatus {
    pub is_connected: bool,
    pub is_syncing: bool,
    pub user_email: Option<String>,
    pub user_name: Option<String>,
    pub user_photo: Option<String>,
    pub last_sync_timestamp: Option<i64>,
    pub last_error: Option<String>,
    pub auto_sync_enabled: bool,
    #[serde(default)]
    pub backend_version: Option<String>,
    #[serde(default)]
    pub backend_build_timestamp: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingDeletion {
    #[serde(default)]
    pub drive_id: Option<String>,
    pub deleted_at: i64,
    #[serde(default)]
    pub account_key: Option<String>,
    #[serde(default)]
    pub note_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileManifestItem {
    pub drive_id: String,
    pub md5: String,
    pub local_mtime: i64,
    pub remote_mtime: String,
    #[serde(default)]
    pub local_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncManifest {
    pub version: u32,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub account_email: Option<String>,
    pub drive_folder_id: String,
    pub last_sync_timestamp: i64,
    pub files: HashMap<String, FileManifestItem>,
    #[serde(default)]
    pub pending_deletions: HashMap<String, PendingDeletion>,
    #[serde(default)]
    pub last_error: Option<String>,
}

impl Default for SyncManifest {
    fn default() -> Self {
        Self {
            version: 1,
            account_id: None,
            account_email: None,
            drive_folder_id: String::new(),
            last_sync_timestamp: 0,
            files: HashMap::new(),
            pending_deletions: HashMap::new(),
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SyncResult {
    #[serde(default)]
    pub sync_id: String,
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    pub conflicts: Vec<String>,
    pub deleted_remote: Vec<String>,
    pub errors: Vec<String>,
    /// `true` si quedaron notas locales esperando consentimiento explícito
    /// para la cuenta activa (AUD-001).
    #[serde(default)]
    pub pending_authorization: bool,
    /// Notas cuya subida se bloqueó por falta de autorización en este ciclo.
    #[serde(default)]
    pub blocked_uploads: Vec<String>,
    #[serde(default)]
    pub archive_conflicts: Vec<String>,
    #[serde(default)]
    pub health_status: Option<BackupHealthStatus>,
    #[serde(default)]
    pub skipped_items: Vec<SkippedBackupItem>,
    #[serde(default)]
    pub unresolved_conflicts: Vec<ConflictRecord>,
    #[serde(default)]
    pub remote_preferences_json: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveFileMetadata {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub modified_time: Option<String>,
    #[serde(default)]
    pub created_time: Option<String>,
    #[serde(default)]
    pub md5_checksum: Option<String>,
    #[serde(default)]
    pub head_revision_id: Option<String>,
    #[serde(default)]
    pub trashed: Option<bool>,
    #[serde(default)]
    pub parents: Option<Vec<String>>,
    #[serde(default)]
    pub app_properties: Option<HashMap<String, String>>,
}

#[allow(dead_code)]
pub const CURRENT_PROTOCOL_VERSION: u32 = 3;
#[allow(dead_code)]
pub const MIN_SUPPORTED_READ_PROTOCOL: u32 = 1;
#[allow(dead_code)]
pub const MIN_SUPPORTED_WRITE_PROTOCOL: u32 = 3;

#[allow(dead_code)]
pub const APP_PROP_OWNER: &str = "lyra_owner";
#[allow(dead_code)]
pub const APP_PROP_OWNER_VALUE: &str = "lyra";
#[allow(dead_code)]
pub const APP_PROP_KIND: &str = "lyra_kind";
#[allow(dead_code)]
pub const APP_PROP_ID: &str = "lyra_id";
#[allow(dead_code)]
pub const APP_PROP_ACCT: &str = "lyra_acct";
#[allow(dead_code)]
pub const APP_PROP_PROTO: &str = "lyra_proto";
#[allow(dead_code)]
pub const APP_PROP_MIN_R: &str = "lyra_min_r";
#[allow(dead_code)]
pub const APP_PROP_MIN_W: &str = "lyra_min_w";
#[allow(dead_code)]
pub const APP_PROP_EVENT_ID: &str = "lyra_event_id";
#[allow(dead_code)]
pub const APP_PROP_TARGET_DRIVE_ID: &str = "lyra_target_drive_id";
#[allow(dead_code)]
pub const APP_PROP_SUPERSEDES_DRIVE_ID: &str = "lyra_supersedes_drive_id";
#[allow(dead_code)]
pub const APP_PROP_EXPECTED_BASE_MD5: &str = "lyra_expected_base_md5";
#[allow(dead_code)]
pub const APP_PROP_OP_ID: &str = "lyra_op_id";

/// Errores de sesión OAuth (nunca se clasifican como estado de un archivo individual).
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuthFailure {
    SessionRevokedOrExpired { detail: String },
    OAuthConfigError { detail: String },
    TransientAuthError { detail: String },
}

/// Estado remoto por recurso en Drive v3 con clasificación granular de HTTP 403.
#[allow(dead_code, clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteItemStatus {
    Active(DriveFileMetadata),
    Trashed(DriveFileMetadata),
    NotFound,
    AccessLost { reason: String },
    RateLimited { retry_after_secs: Option<u64> },
    QuotaExceeded,
    Restricted { reason: String, message: String },
    Unknown(String),
}

/// Resultado de una creación remota con ID preasignado (`files.generateIds`).
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateOrConflict<T> {
    Created(T),
    ConflictAlreadyExists,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    Root,
    Folder,
    Note,
    Meta,
    TombstonesDir,
    Tombstone,
}

impl ResourceKind {
    #[allow(dead_code)]
    pub fn as_str(&self) -> &'static str {
        match self {
            ResourceKind::Root => "root",
            ResourceKind::Folder => "folder",
            ResourceKind::Note => "note",
            ResourceKind::Meta => "meta",
            ResourceKind::TombstonesDir => "tombstones_dir",
            ResourceKind::Tombstone => "tombstone",
        }
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolCompatibility {
    Compatible,
    LegacyUpgradeable,
    ReadOnlyIncompatible { min_writer: u32 },
    Unsupported { reason: String },
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnershipVerificationError {
    MissingOrInvalidOwner,
    AccountMismatch,
    KindMismatch,
    IdMismatch,
    ManifestDriveIdMismatch,
    InvalidParentHierarchy(String),
    MimeMismatch,
    ProtocolUnsupported(String),
}

impl std::fmt::Display for OwnershipVerificationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingOrInvalidOwner => write!(f, "El recurso remoto no tiene marca verificable de propiedad de Lyra"),
            Self::AccountMismatch => write!(f, "El recurso remoto pertenece a otra cuenta de Google"),
            Self::KindMismatch => write!(f, "El tipo del recurso remoto (lyra_kind) no coincide"),
            Self::IdMismatch => write!(f, "El identificador lyra_id del recurso remoto no coincide"),
            Self::ManifestDriveIdMismatch => write!(f, "El drive_id remoto no coincide con el registrado en el manifiesto"),
            Self::InvalidParentHierarchy(msg) => write!(f, "Jerarquía de padres inválida en Drive: {msg}"),
            Self::MimeMismatch => write!(f, "El tipo MIME remoto no coincide con el esperado"),
            Self::ProtocolUnsupported(msg) => write!(f, "Protocolo remoto incompatible: {msg}"),
        }
    }
}

pub const MANIFEST_V3_SCHEMA_VERSION: u32 = 3;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionKind {
    File,
    Folder,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BackupHealthStatus {
    #[default]
    Healthy,
    PartialWithSkipped,
    HasConflicts,
    NeedsAttention,
    MetaVersionUnsupported,
    ProtocolUnsupported,
    Error,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuspendedReason {
    RemoteNotFoundAmbiguous,
    AccessLost,
    ProtocolWriteIncompatible,
    ProtocolUnsupported,
    OwnershipAnomaly,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SyncItemState {
    #[default]
    Synced,
    Conflicted { conflict_id: String },
    Suspended { reason: SuspendedReason, detected_at: i64 },
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderManifestEntry {
    pub lyra_id: String,
    pub drive_id: String,
    pub parent_drive_id: String,
    pub rel_path: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileManifestEntry {
    pub lyra_id: String,
    pub drive_id: String,
    pub parent_drive_id: String,
    pub rel_path: String,
    pub synced_sha256: String,
    pub synced_md5: String,
    pub synced_local_size: u64,
    pub synced_local_mtime: i64,
    pub synced_remote_mtime: String,
    #[serde(default)]
    pub sync_state: SyncItemState,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetaManifestEntry {
    pub drive_id: String,
    pub md5: String,
    pub schema_version: u32,
    pub updated_at: i64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingDeletionV3 {
    pub event_id: String,
    pub lyra_id: String,
    pub kind: DeletionKind,
    pub drive_id: String,
    pub rel_path: String,
    pub last_synced_sha256: Option<String>,
    pub last_synced_md5: Option<String>,
    pub parent_folder_tombstone_id: Option<String>,
    pub deleted_at: i64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    ContentDiverged,
    PathCollision,
    EditedAfterRemoteDelete,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictCopySnapshot {
    pub copy_note_id: String,
    pub rel_path: String,
    pub initial_sha256: String,
    pub initial_md5: String,
    pub source_remote_md5: String,
    #[serde(default)]
    pub source_remote_revision_id: Option<String>,
    pub created_at: i64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictRecord {
    pub conflict_id: String,
    pub lyra_id: String,
    pub kind: ConflictKind,
    #[serde(default)]
    pub drive_id: Option<String>,
    pub original_rel_path: String,
    #[serde(default)]
    pub base_sha256: Option<String>,
    #[serde(default)]
    pub base_md5: Option<String>,
    pub local_sha256_at_detection: String,
    #[serde(default)]
    pub primary_copy: Option<ConflictCopySnapshot>,
    #[serde(default)]
    pub additional_snapshots: Vec<ConflictCopySnapshot>,
    #[serde(default)]
    pub latest_remote_md5: Option<String>,
    #[serde(default)]
    pub latest_remote_sha256: Option<String>,
    #[serde(default)]
    pub latest_remote_revision_id: Option<String>,
    #[serde(default)]
    pub latest_remote_mtime: Option<String>,
    pub detected_at: i64,
}

#[allow(dead_code, clippy::enum_variant_names)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DualVersionResolution {
    KeepLocal,
    KeepRemote,
    KeepBoth,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDeletedResolution {
    KeepLocalAsNewNote,
    DiscardLocalToTrash,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "action", rename_all = "snake_case")]
pub enum ConflictResolutionAction {
    DualVersion(DualVersionResolution),
    RemoteDeleted(RemoteDeletedResolution),
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    TooLarge { bytes: u64, limit_bytes: u64 },
    UnsupportedExtension,
    Symlink,
    InvalidName,
    Unreadable { detail: String },
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkippedBackupItem {
    pub rel_path: String,
    pub reason: SkipReason,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupManifestV3 {
    pub version: u32,
    pub device_id: String,
    pub account_sub: String,
    pub account_email: String,
    pub drive_root_folder_id: String,
    #[serde(default)]
    pub tombstones_dir_drive_id: Option<String>,
    pub last_backup_timestamp: i64,
    #[serde(default)]
    pub last_status: BackupHealthStatus,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub folders: std::collections::BTreeMap<String, FolderManifestEntry>,
    #[serde(default)]
    pub files: std::collections::BTreeMap<String, FileManifestEntry>,
    #[serde(default)]
    pub meta: Option<MetaManifestEntry>,
    #[serde(default)]
    pub meta_base_json: Option<serde_json::Value>,
    #[serde(default)]
    pub pending_deletions: std::collections::BTreeMap<String, PendingDeletionV3>,
    #[serde(default)]
    pub unresolved_conflicts: std::collections::BTreeMap<String, ConflictRecord>,
    #[serde(default)]
    pub conflict_copy_ids: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub tombstoned_orphans: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub last_skipped: Vec<SkippedBackupItem>,
    /// Única guarda de seguridad por cuenta (`account_sub`): último snapshot remoto conocido.
    #[serde(default)]
    pub last_known_snapshot_id: Option<String>,
}

impl BackupManifestV3 {
    #[allow(dead_code)]
    pub fn new(device_id: String, account_sub: String, account_email: String) -> Self {
        Self {
            version: MANIFEST_V3_SCHEMA_VERSION,
            device_id,
            account_sub,
            account_email,
            drive_root_folder_id: String::new(),
            tombstones_dir_drive_id: None,
            last_backup_timestamp: 0,
            last_status: BackupHealthStatus::Healthy,
            last_error: None,
            last_known_snapshot_id: None,
            folders: std::collections::BTreeMap::new(),
            files: std::collections::BTreeMap::new(),
            meta: None,
            meta_base_json: None,
            pending_deletions: std::collections::BTreeMap::new(),
            unresolved_conflicts: std::collections::BTreeMap::new(),
            conflict_copy_ids: std::collections::BTreeSet::new(),
            tombstoned_orphans: std::collections::BTreeSet::new(),
            last_skipped: Vec::new(),
        }
    }
}
