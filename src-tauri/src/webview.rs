//! Proteções e recuperação da WebView no Linux (WebKitGTK):
//! - desabilita o renderizador DMA-BUF do WebKitGTK quando há driver proprietário NVIDIA e o
//!   usuário não definiu `WEBKIT_DISABLE_DMABUF_RENDERER` (evita tela cinza/branca e falhas de
//!   buffer ao trocar foco ou workspace no Wayland/Hyprland e X11);
//! - recupera automaticamente a página se o `WebKitWebProcess` encerrar (`web-process-terminated`),
//!   com limite de tentativas em janela deslizante para evitar loop infinito;
//! - solicita repintura (`queue_draw`) quando a janela recupera o foco ou volta da bandeja.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::WebviewWindow;

const MAX_RELOADS_IN_WINDOW: usize = 3;
const RELOAD_WINDOW: Duration = Duration::from_secs(60);

/// Detecta presença do driver proprietário NVIDIA no Linux usando variáveis de ambiente e caminhos
/// do kernel (injetáveis para testes unitários multiplataforma).
pub fn has_nvidia_gpu(
    get_env: impl Fn(&str) -> Option<String>,
    path_exists: impl Fn(&str) -> bool,
) -> bool {
    let env_mentions_nvidia = |key: &str| {
        get_env(key)
            .map(|v| v.to_ascii_lowercase().contains("nvidia"))
            .unwrap_or(false)
    };

    env_mentions_nvidia("__GLX_VENDOR_LIBRARY_NAME")
        || env_mentions_nvidia("__EGL_VENDOR_LIBRARY_FILENAMES")
        || env_mentions_nvidia("LIBVA_DRIVER_NAME")
        || path_exists("/proc/driver/nvidia/version")
        || path_exists("/sys/module/nvidia")
}

/// Variáveis de ambiente recomendadas para estabilizar o WebKitGTK no Linux antes da inicialização
/// do GTK/Tauri. Nunca sobrescreve uma escolha explícita já definida pelo usuário no ambiente.
pub fn linux_env_overrides(
    get_env: impl Fn(&str) -> Option<String>,
    path_exists: impl Fn(&str) -> bool,
) -> Vec<(&'static str, &'static str)> {
    if get_env("WEBKIT_DISABLE_DMABUF_RENDERER").is_some() {
        return Vec::new();
    }
    if has_nvidia_gpu(&get_env, &path_exists) {
        return vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")];
    }
    Vec::new()
}

/// Aplica as mitigações de ambiente do WebKitGTK no início do `main()` (antes de subir threads ou
/// inicializar GTK/Tauri).
pub fn apply_linux_env_workarounds() {
    #[cfg(target_os = "linux")]
    {
        use std::env;
        use std::path::Path;
        for (key, value) in
            linux_env_overrides(|k| env::var(k).ok(), |p| Path::new(p).exists())
        {
            env::set_var(key, value);
        }
    }
}

/// Motivo simplificado do encerramento do processo web (independente da plataforma para testes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminationKind {
    Crashed,
    ExceededMemoryLimit,
    TerminatedByApi,
    Other,
}

impl TerminationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Crashed => "crashed",
            Self::ExceededMemoryLimit => "exceeded-memory-limit",
            Self::TerminatedByApi => "terminated-by-api",
            Self::Other => "unknown",
        }
    }
}

/// Decide se o encerramento do processo web foi inesperado e deve disparar recuperação automática.
pub fn should_recover_termination(kind: TerminationKind) -> bool {
    !matches!(kind, TerminationKind::TerminatedByApi)
}

/// Ação de recuperação da WebView após encerramento do processo web.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryAction {
    Reload,
    LoadAppUrl,
}

/// Verifica se a URI atual da WebView está vazia ou em branco (`about:blank`).
pub fn is_blank_uri(uri: Option<&str>) -> bool {
    matches!(uri.map(str::trim), None | Some("") | Some("about:blank"))
}

/// Escolhe entre recarregar a URI atual (quando já aponta para o servidor local) ou navegar de
/// volta para a URL do escritório.
pub fn choose_recovery_action(current_uri: Option<&str>, server_ready: bool) -> RecoveryAction {
    if let Some(uri) = current_uri.map(str::trim) {
        if uri.starts_with("http://127.0.0.1:") || uri.starts_with("http://localhost:") {
            return RecoveryAction::Reload;
        }
    }
    if server_ready {
        RecoveryAction::LoadAppUrl
    } else {
        RecoveryAction::Reload
    }
}

/// Proteção contra loop infinito de recargas caso o processo web caia repetidamente.
#[derive(Debug)]
pub struct ReloadGuard {
    max_reloads: usize,
    window: Duration,
    timestamps: VecDeque<Instant>,
}

impl ReloadGuard {
    pub fn new(max_reloads: usize, window: Duration) -> Self {
        Self {
            max_reloads,
            window,
            timestamps: VecDeque::new(),
        }
    }

    /// Registra e autoriza uma recarga se o limite na janela deslizante ainda não foi atingido.
    pub fn allow_reload(&mut self, now: Instant) -> bool {
        while let Some(&oldest) = self.timestamps.front() {
            let within_window = now
                .checked_duration_since(oldest)
                .map(|elapsed| elapsed < self.window)
                .unwrap_or(true);
            if within_window {
                break;
            }
            self.timestamps.pop_front();
        }

        if self.timestamps.len() >= self.max_reloads {
            return false;
        }
        self.timestamps.push_back(now);
        true
    }
}

impl Default for ReloadGuard {
    fn default() -> Self {
        Self::new(MAX_RELOADS_IN_WINDOW, RELOAD_WINDOW)
    }
}

/// Estado compartilhado para recuperação e repintura da WebView principal.
#[derive(Clone)]
pub struct RecoveryHandle {
    app_url: String,
    server_ready: Arc<AtomicBool>,
    guard: Arc<Mutex<ReloadGuard>>,
}

impl RecoveryHandle {
    pub fn new(app_url: String, server_ready: Arc<AtomicBool>) -> Self {
        Self {
            app_url,
            server_ready,
            guard: Arc::new(Mutex::new(ReloadGuard::default())),
        }
    }

    /// Marca que o servidor local subiu e a janela já foi direcionada ao escritório.
    pub fn mark_server_ready(&self) {
        self.server_ready.store(true, Ordering::SeqCst);
    }

    #[cfg(target_os = "linux")]
    fn try_allow_reload(&self) -> bool {
        self.guard
            .lock()
            .map(|mut g| g.allow_reload(Instant::now()))
            .unwrap_or(false)
    }

    /// Conecta a recuperação automática de `web-process-terminated` na WebView (Linux/WebKitGTK).
    pub fn attach(&self, win: &WebviewWindow) {
        #[cfg(target_os = "linux")]
        {
            use crate::i18n::tr;
            use gtk::prelude::WidgetExt;
            use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

            let state = self.clone();
            let _ = win.with_webview(move |platform_webview| {
                let wv = platform_webview.inner();
                wv.connect_web_process_terminated(move |webview, reason| {
                    let kind = match reason {
                        WebProcessTerminationReason::Crashed => TerminationKind::Crashed,
                        WebProcessTerminationReason::ExceededMemoryLimit => {
                            TerminationKind::ExceededMemoryLimit
                        }
                        WebProcessTerminationReason::TerminatedByApi => {
                            TerminationKind::TerminatedByApi
                        }
                        _ => TerminationKind::Other,
                    };
                    if !should_recover_termination(kind) {
                        return;
                    }

                    let t = tr();
                    if !state.try_allow_reload() {
                        eprintln!(
                            "[habblaud-desktop] {}",
                            t.fmt("logWebviewCrashLimit", &[&kind.as_str()])
                        );
                        return;
                    }

                    eprintln!(
                        "[habblaud-desktop] {}",
                        t.fmt("logWebviewReloading", &[&kind.as_str()])
                    );
                    let current = webview.uri();
                    let ready = state.server_ready.load(Ordering::SeqCst);
                    match choose_recovery_action(current.as_deref(), ready) {
                        RecoveryAction::Reload => webview.reload(),
                        RecoveryAction::LoadAppUrl => webview.load_uri(&state.app_url),
                    }
                    webview.queue_draw();
                });
            });
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = win;
        }
    }

    /// Ao recuperar foco ou reabrir a janela da bandeja, solicita repintura no GTK/WebKitGTK e
    /// recarrega o escritório caso a WebView tenha ficado sem URI após o servidor já estar pronto.
    pub fn on_focus(&self, win: &WebviewWindow) {
        #[cfg(target_os = "linux")]
        {
            use crate::i18n::tr;
            use gtk::prelude::WidgetExt;
            use webkit2gtk::WebViewExt;

            let state = self.clone();
            let _ = win.with_webview(move |platform_webview| {
                let wv = platform_webview.inner();
                let ready = state.server_ready.load(Ordering::SeqCst);
                if ready && is_blank_uri(wv.uri().as_deref()) && state.try_allow_reload() {
                    let t = tr();
                    eprintln!(
                        "[habblaud-desktop] {}",
                        t.fmt("logWebviewReloading", &[&"blank-uri"])
                    );
                    wv.load_uri(&state.app_url);
                }
                wv.queue_draw();
                if let Some(toplevel) = wv.toplevel() {
                    toplevel.queue_draw();
                }
            });
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = win;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| {
            pairs
                .iter()
                .find(|(name, _)| *name == k)
                .map(|(_, val)| val.to_string())
        }
    }

    fn paths_of<'a>(paths: &'a [&'a str]) -> impl Fn(&str) -> bool + 'a {
        move |p| paths.contains(&p)
    }

    #[test]
    fn detects_nvidia_from_env_or_kernel_paths() {
        assert!(!has_nvidia_gpu(env_of(&[]), paths_of(&[])));
        assert!(has_nvidia_gpu(
            env_of(&[("__GLX_VENDOR_LIBRARY_NAME", "nvidia")]),
            paths_of(&[])
        ));
        assert!(has_nvidia_gpu(
            env_of(&[(
                "__EGL_VENDOR_LIBRARY_FILENAMES",
                "/usr/share/glvnd/egl_vendor.d/10_nvidia.json"
            )]),
            paths_of(&[])
        ));
        assert!(has_nvidia_gpu(
            env_of(&[("LIBVA_DRIVER_NAME", "NVIDIA")]),
            paths_of(&[])
        ));
        assert!(has_nvidia_gpu(
            env_of(&[]),
            paths_of(&["/proc/driver/nvidia/version"])
        ));
        assert!(has_nvidia_gpu(
            env_of(&[]),
            paths_of(&["/sys/module/nvidia"])
        ));
    }

    #[test]
    fn linux_env_overrides_sets_dmabuf_disable_only_for_nvidia_without_user_override() {
        assert_eq!(
            linux_env_overrides(env_of(&[]), paths_of(&[])),
            Vec::<(&str, &str)>::new()
        );
        assert_eq!(
            linux_env_overrides(
                env_of(&[("__GLX_VENDOR_LIBRARY_NAME", "nvidia")]),
                paths_of(&[])
            ),
            vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]
        );
        // Respeita escolha explícita do usuário (inclusive "0").
        assert_eq!(
            linux_env_overrides(
                env_of(&[
                    ("__GLX_VENDOR_LIBRARY_NAME", "nvidia"),
                    ("WEBKIT_DISABLE_DMABUF_RENDERER", "0"),
                ]),
                paths_of(&["/proc/driver/nvidia/version"])
            ),
            Vec::<(&str, &str)>::new()
        );
    }

    #[test]
    fn recovers_only_on_unexpected_web_process_termination() {
        assert!(should_recover_termination(TerminationKind::Crashed));
        assert!(should_recover_termination(
            TerminationKind::ExceededMemoryLimit
        ));
        assert!(should_recover_termination(TerminationKind::Other));
        assert!(!should_recover_termination(
            TerminationKind::TerminatedByApi
        ));
    }

    #[test]
    fn chooses_reload_for_local_url_and_load_app_url_when_blank_and_ready() {
        assert_eq!(
            choose_recovery_action(Some("http://127.0.0.1:4747/?app=1"), true),
            RecoveryAction::Reload
        );
        assert_eq!(
            choose_recovery_action(Some("http://localhost:4747/?mock=1"), true),
            RecoveryAction::Reload
        );
        assert_eq!(
            choose_recovery_action(Some("about:blank"), true),
            RecoveryAction::LoadAppUrl
        );
        assert_eq!(choose_recovery_action(None, true), RecoveryAction::LoadAppUrl);
        assert_eq!(
            choose_recovery_action(Some("tauri://localhost/"), true),
            RecoveryAction::LoadAppUrl
        );
        assert_eq!(
            choose_recovery_action(Some("tauri://localhost/"), false),
            RecoveryAction::Reload
        );
    }

    #[test]
    fn identifies_blank_uris() {
        assert!(is_blank_uri(None));
        assert!(is_blank_uri(Some("")));
        assert!(is_blank_uri(Some("   ")));
        assert!(is_blank_uri(Some("about:blank")));
        assert!(!is_blank_uri(Some("http://127.0.0.1:4747/?app=1")));
    }

    #[test]
    fn reload_guard_limits_reloads_within_sliding_window() {
        let mut guard = ReloadGuard::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        assert!(guard.allow_reload(t0));
        assert!(guard.allow_reload(t0 + Duration::from_secs(5)));
        assert!(guard.allow_reload(t0 + Duration::from_secs(10)));
        assert!(!guard.allow_reload(t0 + Duration::from_secs(20)));
        // Depois da janela do 1º evento expirar, volta a permitir.
        assert!(guard.allow_reload(t0 + Duration::from_secs(61)));
        assert!(!guard.allow_reload(t0 + Duration::from_secs(62)));
    }
}
