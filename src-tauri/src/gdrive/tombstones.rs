#![allow(dead_code)]

use super::types::DeletionKind;
use crate::workspace::{backup_path_for, write_with_durable_backup};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const TOMBSTONES_CACHE_FILE: &str = ".gdrive_tombstones_cache.json";
pub const TOMBSTONES_CACHE_VERSION: u32 = 1;
pub const TOMBSTONE_EVENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteTombstoneEvent {
    pub schema_version: u32,
    pub event_id: String,
    pub lyra_id: String,
    pub drive_id: String,
    pub kind: DeletionKind,
    pub deleted_at: i64,
    pub deleted_by_device_id: String,
    #[serde(default)]
    pub last_synced_sha256: Option<String>,
    #[serde(default)]
    pub last_synced_md5: Option<String>,
    pub rel_path_hint: String,
    #[serde(default)]
    pub parent_folder_tombstone_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncNotificationKind {
    RemoteDeletedMovedToTrash,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentSyncNotification {
    pub id: String,
    pub event_id: String,
    pub kind: SyncNotificationKind,
    pub rel_path_hint: String,
    pub created_at: i64,
    pub acknowledged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TombstonesCache {
    pub version: u32,
    /// Mapa de tombstone_drive_id -> event_id (evita re-descargar eventos ya cacheados).
    #[serde(default)]
    pub downloaded_drive_ids: BTreeMap<String, String>,
    /// Eventos deduplicados por `event_id`.
    #[serde(default)]
    pub events_by_id: BTreeMap<String, RemoteTombstoneEvent>,
    /// Eventos cuyos efectos locales ya finalizaron (por `event_id`).
    #[serde(default)]
    pub applied_event_ids: BTreeSet<String>,
    /// Notificaciones persistentes idempotentes indexadas por `id` ("tombstone:<event_id>").
    #[serde(default)]
    pub notifications: BTreeMap<String, PersistentSyncNotification>,
}

impl Default for TombstonesCache {
    fn default() -> Self {
        Self {
            version: TOMBSTONES_CACHE_VERSION,
            downloaded_drive_ids: BTreeMap::new(),
            events_by_id: BTreeMap::new(),
            applied_event_ids: BTreeSet::new(),
            notifications: BTreeMap::new(),
        }
    }
}

impl TombstonesCache {
    pub fn notification_id_for_event(event_id: &str) -> String {
        format!("tombstone:{event_id}")
    }

    /// Upsert idempotente de notificación persistente:
    /// nunca duplica la entrada y conserva `acknowledged == true` si ya fue reconocida.
    pub fn upsert_tombstone_notification(
        &mut self,
        event_id: &str,
        rel_path_hint: &str,
        created_at: i64,
    ) {
        let notif_id = Self::notification_id_for_event(event_id);
        let was_acknowledged = self
            .notifications
            .get(&notif_id)
            .map(|n| n.acknowledged)
            .unwrap_or(false);

        self.notifications.insert(
            notif_id.clone(),
            PersistentSyncNotification {
                id: notif_id,
                event_id: event_id.to_string(),
                kind: SyncNotificationKind::RemoteDeletedMovedToTrash,
                rel_path_hint: rel_path_hint.to_string(),
                created_at,
                acknowledged: was_acknowledged,
            },
        );
    }

    pub fn acknowledge_notification(&mut self, notification_id: &str) -> bool {
        if let Some(notif) = self.notifications.get_mut(notification_id) {
            notif.acknowledged = true;
            true
        } else {
            false
        }
    }

    /// Inserta un evento remoto deduplicando por `event_id`.
    pub fn insert_remote_event(&mut self, tombstone_drive_id: &str, event: RemoteTombstoneEvent) {
        self.downloaded_drive_ids
            .insert(tombstone_drive_id.to_string(), event.event_id.clone());
        self.events_by_id
            .entry(event.event_id.clone())
            .or_insert(event);
    }
}

pub fn tombstones_cache_path(ws_dir: &Path) -> PathBuf {
    ws_dir.join(TOMBSTONES_CACHE_FILE)
}

pub fn load_tombstones_cache(ws_dir: &Path) -> Result<TombstonesCache, String> {
    let path = tombstones_cache_path(ws_dir);
    if !path.exists() && !backup_path_for(&path).exists() {
        return Ok(TombstonesCache::default());
    }
    if path.exists() {
        if let Ok(raw) = fs::read(&path) {
            if let Ok(parsed) = serde_json::from_slice::<TombstonesCache>(&raw) {
                if parsed.version == TOMBSTONES_CACHE_VERSION {
                    return Ok(parsed);
                }
            }
        }
    }
    let bak = backup_path_for(&path);
    if bak.exists() {
        if let Ok(raw) = fs::read(&bak) {
            if let Ok(parsed) = serde_json::from_slice::<TombstonesCache>(&raw) {
                if parsed.version == TOMBSTONES_CACHE_VERSION {
                    return Ok(parsed);
                }
            }
        }
    }
    Err(format!(
        "La caché de tombstones '{}' y su respaldo están corruptos",
        path.display()
    ))
}

pub fn save_tombstones_cache(ws_dir: &Path, cache: &TombstonesCache) -> Result<(), String> {
    let path = tombstones_cache_path(ws_dir);
    let bytes = serde_json::to_vec_pretty(cache)
        .map_err(|e| format!("Error serializando caché de tombstones: {e}"))?;
    write_with_durable_backup(&path, &bytes, |raw| {
        serde_json::from_slice::<TombstonesCache>(raw)
            .is_ok_and(|c| c.version == TOMBSTONES_CACHE_VERSION)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_tombstone_notification_upsert_is_idempotent_and_preserves_acknowledged() {
        let mut cache = TombstonesCache::default();
        cache.upsert_tombstone_notification("ev_1", "nota.md", 1000);
        assert_eq!(cache.notifications.len(), 1);
        assert!(!cache.notifications["tombstone:ev_1"].acknowledged);

        assert!(cache.acknowledge_notification("tombstone:ev_1"));
        // Repetir upsert durante recuperación WAL no debe duplicar ni perder acknowledged=true
        cache.upsert_tombstone_notification("ev_1", "nota.md", 1000);
        assert_eq!(cache.notifications.len(), 1);
        assert!(cache.notifications["tombstone:ev_1"].acknowledged);
    }

    #[test]
    fn test_tombstones_cache_allows_second_deletion_after_restore_with_new_event_id() {
        let dir = TempDir::new().unwrap();
        let mut cache = TombstonesCache::default();
        let ev1 = RemoteTombstoneEvent {
            schema_version: TOMBSTONE_EVENT_SCHEMA_VERSION,
            event_id: "ev_1".into(),
            lyra_id: "note_1".into(),
            drive_id: "d_1".into(),
            kind: DeletionKind::File,
            deleted_at: 1000,
            deleted_by_device_id: "pc1".into(),
            last_synced_sha256: Some("sha".into()),
            last_synced_md5: Some("md5".into()),
            rel_path_hint: "nota.md".into(),
            parent_folder_tombstone_id: None,
        };
        let mut ev2 = ev1.clone();
        ev2.event_id = "ev_2".into();
        ev2.deleted_at = 2000;

        cache.insert_remote_event("t_d_1", ev1);
        cache.applied_event_ids.insert("ev_1".into());
        cache.insert_remote_event("t_d_2", ev2);

        save_tombstones_cache(dir.path(), &cache).unwrap();
        let loaded = load_tombstones_cache(dir.path()).unwrap();
        assert!(loaded.applied_event_ids.contains("ev_1"));
        assert!(!loaded.applied_event_ids.contains("ev_2"));
        assert_eq!(loaded.events_by_id.len(), 2);
    }
}
