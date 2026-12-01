//! Preferências locais do aplicativo desktop salvas em `app_config_dir/settings.json`.
//! Desligado por padrão; nunca altera variáveis de ambiente do sistema.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const SETTINGS_FILE: &str = "settings.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    /// Liga o terminal interativo (opt-in) quando o servidor é gerenciado pelo app e
    /// `HABBLAUD_PTY` não está definido no ambiente.
    #[serde(default)]
    pub interactive_terminal: bool,
}

impl DesktopSettings {
    pub fn path_in(config_dir: &Path) -> PathBuf {
        config_dir.join(SETTINGS_FILE)
    }

    pub fn load(config_dir: Option<&Path>) -> Self {
        let Some(dir) = config_dir else {
            return Self::default();
        };
        let path = Self::path_in(dir);
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn save(&self, config_dir: Option<&Path>) -> Result<(), String> {
        let dir = config_dir.ok_or_else(|| "Pasta de configuração indisponível".to_string())?;
        fs::create_dir_all(dir)
            .map_err(|e| format!("Falha ao criar pasta de configuração: {e}"))?;
        let path = Self::path_in(dir);
        let mut json = serde_json::to_string_pretty(self)
            .map_err(|e| format!("Falha ao serializar configuração: {e}"))?;
        json.push('\n');
        fs::write(&path, json).map_err(|e| format!("Falha ao gravar configuração: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "habblaud-desktop-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn defaults_to_disabled_and_persists_roundtrip() {
        let dir = unique_temp_dir("settings");
        assert!(!DesktopSettings::load(Some(&dir)).interactive_terminal);
        assert!(!DesktopSettings::load(None).interactive_terminal);

        let enabled = DesktopSettings {
            interactive_terminal: true,
        };
        enabled.save(Some(&dir)).expect("save enabled");
        assert_eq!(DesktopSettings::load(Some(&dir)), enabled);

        let raw = fs::read_to_string(DesktopSettings::path_in(&dir)).expect("read json");
        assert!(raw.contains("\"interactiveTerminal\": true"));

        let disabled = DesktopSettings {
            interactive_terminal: false,
        };
        disabled.save(Some(&dir)).expect("save disabled");
        assert_eq!(DesktopSettings::load(Some(&dir)), disabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_json_falls_back_to_disabled() {
        let dir = unique_temp_dir("settings-invalid");
        fs::create_dir_all(&dir).expect("mkdir");
        fs::write(DesktopSettings::path_in(&dir), "{invalid").expect("write");
        assert!(!DesktopSettings::load(Some(&dir)).interactive_terminal);
        let _ = fs::remove_dir_all(&dir);
    }
}
