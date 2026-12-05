//! Ícone na bandeja do sistema (*system tray*), menu contextual, autostart, terminal interativo
//! opt-in e monitor em segundo plano de `/api/mod/summary` e `/api/health`.

use crate::i18n::{tr, Tr};
use crate::server::{
    check_health, env_pty_override, fetch_health, fetch_summary, format_tray_status,
    format_tray_tooltip, HealthStatus, ManagedServer,
};
use crate::settings::DesktopSettings;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "habblaud-tray";
const MENU_OPEN: &str = "open";
const MENU_STATUS: &str = "status";
const MENU_AUTOSTART: &str = "autostart";
const MENU_INTERACTIVE_TERMINAL: &str = "interactive-terminal";
const MENU_RESTART: &str = "restart";
const MENU_QUIT: &str = "quit";
const SUMMARY_POLL_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtyMenuState {
    pub text: String,
    pub enabled: bool,
    pub checked: bool,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartMenuState {
    pub text: String,
    pub enabled: bool,
}

/// Calcula texto, estado habilitado e marcação do item "Terminal interativo" na bandeja.
pub fn resolve_pty_menu_state(
    t: &Tr,
    env_pty: Option<bool>,
    owned: bool,
    saved_enabled: bool,
    restarting: bool,
    health: Option<&HealthStatus>,
) -> PtyMenuState {
    if let Some(env_on) = env_pty {
        let unavailable_reason = health
            .filter(|h| !h.pty && !h.pty_available)
            .and_then(|h| h.pty_reason.clone());
        return PtyMenuState {
            text: t.get("menuInteractiveTerminalEnv"),
            enabled: false,
            checked: env_on,
            unavailable_reason,
        };
    }

    if restarting {
        return PtyMenuState {
            text: t.get("menuInteractiveTerminal"),
            enabled: false,
            checked: saved_enabled,
            unavailable_reason: None,
        };
    }

    let Some(h) = health else {
        return PtyMenuState {
            text: t.get("menuInteractiveTerminal"),
            enabled: false,
            checked: saved_enabled,
            unavailable_reason: None,
        };
    };

    if !owned {
        return PtyMenuState {
            text: t.get("menuInteractiveTerminalExternal"),
            enabled: false,
            checked: h.pty,
            unavailable_reason: None,
        };
    }

    if !h.pty && !h.pty_available {
        // Se já estava ligado em settings.json, mantém habilitado e marcado para permitir desligar
        // pela bandeja em vez de deixar HABBLAUD_PTY=1 preso em toda inicialização.
        return PtyMenuState {
            text: t.get("menuInteractiveTerminalUnavailable"),
            enabled: saved_enabled,
            checked: saved_enabled,
            unavailable_reason: h.pty_reason.clone(),
        };
    }

    PtyMenuState {
        text: t.get("menuInteractiveTerminal"),
        enabled: true,
        checked: saved_enabled,
        unavailable_reason: None,
    }
}

/// Calcula texto e estado habilitado do item "Reiniciar servidor" na bandeja.
///
/// Só fica desabilitado com um servidor externo respondendo, que o app não consegue reiniciar. Sem servidor nenhum
/// (falha ao iniciar ou o externo caiu), o item continua habilitado: é a nova tentativa de subir o servidor do app.
pub fn resolve_restart_menu_state(
    t: &Tr,
    owned: bool,
    health: Option<&HealthStatus>,
) -> RestartMenuState {
    if !owned && health.is_some_and(|h| h.ok) {
        return RestartMenuState {
            text: t.get("menuRestartExternal"),
            enabled: false,
        };
    }

    RestartMenuState {
        text: t.get("menuRestart"),
        enabled: true,
    }
}

#[derive(Clone)]
pub struct TrayControls {
    pty_item: CheckMenuItem<Wry>,
    restart_item: MenuItem<Wry>,
    restarting: Arc<AtomicBool>,
    last_logged_reason: Arc<Mutex<Option<String>>>,
}

impl TrayControls {
    /// Atualiza o item na bandeja usando uma leitura já obtida de `/api/health` (sem I/O).
    pub fn sync_with_health(&self, server: &ManagedServer, health: Option<&HealthStatus>) {
        let t = tr();
        let owned = server.is_owned();
        let state = resolve_pty_menu_state(
            &t,
            env_pty_override(),
            owned,
            server.pty_enabled(),
            self.restarting.load(Ordering::SeqCst),
            health,
        );
        let _ = self.pty_item.set_text(&state.text);
        let _ = self.pty_item.set_enabled(state.enabled);
        let _ = self.pty_item.set_checked(state.checked);

        // Item "Reiniciar servidor": desabilitado só com um servidor externo respondendo.
        let restart = resolve_restart_menu_state(&t, owned, health);
        let _ = self.restart_item.set_text(&restart.text);
        let _ = self.restart_item.set_enabled(restart.enabled);

        if let Ok(mut last) = self.last_logged_reason.lock() {
            if state.unavailable_reason != *last {
                if let Some(ref reason) = state.unavailable_reason {
                    eprintln!(
                        "[habblaud-desktop] {}",
                        t.fmt("logInteractiveTerminalUnavailable", &[reason])
                    );
                }
                *last = state.unavailable_reason;
            }
        }
    }

    /// Consulta `/api/health` e atualiza o item na bandeja (chamar apenas em thread de fundo).
    pub fn sync(&self, server: &ManagedServer) {
        let health = fetch_health(server.port());
        self.sync_with_health(server, health.as_ref());
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(recovery) = app.try_state::<crate::webview::RecoveryHandle>() {
            recovery.on_focus(&window);
        }
    }
}

fn reload_main_window(app: &AppHandle, server: &ManagedServer) {
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(url) = server.app_url().parse::<tauri::Url>() {
            let _ = win.navigate(url);
        }
    }
}

fn apply_pty_toggle(
    app: AppHandle,
    server: ManagedServer,
    config_dir: Option<PathBuf>,
    controls: TrayControls,
    enable: bool,
) {
    if controls.restarting.swap(true, Ordering::SeqCst) {
        return;
    }

    let settings = DesktopSettings {
        interactive_terminal: enable,
    };
    if let Err(err) = settings.save(config_dir.as_deref()) {
        eprintln!("[habblaud-desktop] {err}");
        controls.restarting.store(false, Ordering::SeqCst);
        let srv = server.clone();
        let ctrl = controls.clone();
        thread::spawn(move || ctrl.sync(&srv));
        return;
    }

    server.set_pty_enabled(enable);
    controls.sync_with_health(&server, None);

    thread::spawn(move || {
        match server.restart() {
            Ok(()) => reload_main_window(&app, &server),
            Err(err) => eprintln!("[habblaud-desktop] {err}"),
        }
        controls.restarting.store(false, Ordering::SeqCst);
        controls.sync(&server);
    });
}

pub fn setup_tray(
    app: &AppHandle,
    server: ManagedServer,
    config_dir: Option<PathBuf>,
    shutdown: Arc<AtomicBool>,
) -> tauri::Result<TrayControls> {
    let t = tr();
    let open_item = MenuItem::with_id(app, MENU_OPEN, t.get("menuOpen"), true, None::<&str>)?;
    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS,
        t.get("menuConnecting"),
        false,
        None::<&str>,
    )?;
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart_item = CheckMenuItem::with_id(
        app,
        MENU_AUTOSTART,
        t.get("menuAutostart"),
        true,
        autostart_enabled,
        None::<&str>,
    )?;

    let initial_pty = resolve_pty_menu_state(
        &t,
        env_pty_override(),
        server.is_owned(),
        server.pty_enabled(),
        false,
        None,
    );
    let pty_item = CheckMenuItem::with_id(
        app,
        MENU_INTERACTIVE_TERMINAL,
        &initial_pty.text,
        initial_pty.enabled,
        initial_pty.checked,
        None::<&str>,
    )?;

    let restart_item = {
        let state = resolve_restart_menu_state(&t, server.is_owned(), None);
        MenuItem::with_id(app, MENU_RESTART, &state.text, state.enabled, None::<&str>)?
    };
    let quit_item = MenuItem::with_id(app, MENU_QUIT, t.get("menuQuit"), true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &status_item,
            &PredefinedMenuItem::separator(app)?,
            &autostart_item,
            &pty_item,
            &restart_item,
            &PredefinedMenuItem::separator(app)?,
            &quit_item,
        ],
    )?;

    let controls = TrayControls {
        pty_item: pty_item.clone(),
        restart_item: restart_item.clone(),
        restarting: Arc::new(AtomicBool::new(false)),
        last_logged_reason: Arc::new(Mutex::new(None)),
    };

    let server_for_menu = server.clone();
    let shutdown_for_menu = shutdown.clone();
    let autostart_item_for_menu = autostart_item.clone();
    let controls_for_menu = controls.clone();
    let config_dir_for_menu = config_dir;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Habblaud")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_OPEN => show_main_window(app),
            MENU_AUTOSTART => {
                let want = autostart_item_for_menu.is_checked().unwrap_or(false);
                let res = if want {
                    app.autolaunch().enable()
                } else {
                    app.autolaunch().disable()
                };
                if res.is_err() {
                    let actual = app.autolaunch().is_enabled().unwrap_or(false);
                    let _ = autostart_item_for_menu.set_checked(actual);
                }
            }
            MENU_INTERACTIVE_TERMINAL => {
                if env_pty_override().is_some()
                    || !server_for_menu.is_owned()
                    || controls_for_menu.restarting.load(Ordering::SeqCst)
                {
                    let srv = server_for_menu.clone();
                    let ctrl = controls_for_menu.clone();
                    thread::spawn(move || ctrl.sync(&srv));
                    return;
                }

                let want = controls_for_menu.pty_item.is_checked().unwrap_or(false);
                if want {
                    // Mantém desmarcado até o usuário confirmar explicitamente no diálogo nativo.
                    let _ = controls_for_menu.pty_item.set_checked(false);
                    let handle = app.clone();
                    let srv = server_for_menu.clone();
                    let cfg = config_dir_for_menu.clone();
                    let ctrl = controls_for_menu.clone();
                    let port = srv.port();
                    app.dialog()
                        .message(t.fmt("dialogInteractiveTerminalBody", &[&port]))
                        .title(t.get("dialogInteractiveTerminalTitle"))
                        .kind(MessageDialogKind::Warning)
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            t.get("dialogInteractiveTerminalConfirm"),
                            t.get("dialogInteractiveTerminalCancel"),
                        ))
                        .show(move |confirmed| {
                            if confirmed {
                                apply_pty_toggle(handle, srv, cfg, ctrl, true);
                            } else {
                                thread::spawn(move || ctrl.sync(&srv));
                            }
                        });
                } else {
                    apply_pty_toggle(
                        app.clone(),
                        server_for_menu.clone(),
                        config_dir_for_menu.clone(),
                        controls_for_menu.clone(),
                        false,
                    );
                }
            }
            MENU_RESTART => {
                if controls_for_menu.restarting.swap(true, Ordering::SeqCst) {
                    return;
                }

                let srv = server_for_menu.clone();
                let handle = app.clone();
                let ctrl = controls_for_menu.clone();
                ctrl.sync_with_health(&srv, None);
                thread::spawn(move || {
                    // A sondagem de `/api/health` faz I/O e fica nesta thread, fora do callback da bandeja. Com um
                    // servidor externo respondendo, o app não consegue reiniciá-lo: só libera `restarting` e
                    // ressincroniza o menu. Sem servidor nenhum, o reinício sobe o do app.
                    let external = !srv.is_owned() && check_health(srv.port());
                    if !external && srv.restart().is_ok() {
                        reload_main_window(&handle, &srv);
                    }
                    ctrl.restarting.store(false, Ordering::SeqCst);
                    ctrl.sync(&srv);
                });
            }
            MENU_QUIT => {
                shutdown_for_menu.store(true, Ordering::SeqCst);
                server_for_menu.stop();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;

    // Monitor em segundo plano: mantém o tooltip/status atualizados, sincroniza o item do terminal
    // interativo e notifica novos pedidos quando a janela está oculta.
    let handle = app.clone();
    let server_for_monitor = server;
    let controls_for_monitor = controls.clone();
    let port = server_for_monitor.port();
    thread::spawn(move || {
        let mut seen_waiting: HashSet<String> = HashSet::new();
        while !shutdown.load(Ordering::SeqCst) {
            controls_for_monitor.sync(&server_for_monitor);

            if let Some(summary) = fetch_summary(port) {
                let status_text = format_tray_status(&summary, &t);
                let tooltip = format_tray_tooltip(&summary, &t);
                let _ = status_item.set_text(&status_text);
                if let Some(tray) = handle.tray_by_id(TRAY_ID) {
                    let _ = tray.set_tooltip(Some(&tooltip));
                }

                let window_hidden = handle
                    .get_webview_window("main")
                    .map(|w| !w.is_visible().unwrap_or(false) || !w.is_focused().unwrap_or(false))
                    .unwrap_or(true);

                let mut current_waiting = HashSet::new();
                for agent in &summary.waiting {
                    current_waiting.insert(agent.id.clone());
                    if window_hidden && !seen_waiting.contains(&agent.id) {
                        let body = if agent.waiting_for.is_empty() {
                            t.fmt("notifyAttention", &[&agent.name])
                        } else {
                            t.fmt("notifyWaitingFor", &[&agent.name, &agent.waiting_for])
                        };
                        let _ = handle
                            .notification()
                            .builder()
                            .title(format!("Habblaud · {}", agent.room))
                            .body(body)
                            .show();
                    }
                }
                seen_waiting = current_waiting;
            } else {
                let _ = status_item.set_text(t.get("statusServerDown"));
            }
            // Espera fracionada para sair rápido no Quit.
            for _ in 0..25 {
                if shutdown.load(Ordering::SeqCst) {
                    return;
                }
                thread::sleep(SUMMARY_POLL_INTERVAL / 25);
            }
        }
    });

    Ok(controls)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(pty: bool, pty_available: bool, pty_reason: Option<&str>) -> HealthStatus {
        HealthStatus {
            ok: true,
            pty,
            pty_available,
            pty_reason: pty_reason.map(|s| s.to_string()),
        }
    }

    #[test]
    fn resolves_env_override_as_disabled_and_authoritative() {
        let pt = Tr::for_locale("pt-BR");
        let h = health(true, true, None);
        let state = resolve_pty_menu_state(&pt, Some(true), true, false, false, Some(&h));
        assert!(!state.enabled);
        assert!(state.checked);
        assert_eq!(state.text, "Terminal interativo (HABBLAUD_PTY)");

        let off = resolve_pty_menu_state(&pt, Some(false), true, true, false, Some(&health(false, true, None)));
        assert!(!off.enabled);
        assert!(!off.checked);
    }

    #[test]
    fn resolves_external_server_as_disabled_with_remote_state() {
        let pt = Tr::for_locale("pt-BR");
        let h = health(true, true, None);
        let state = resolve_pty_menu_state(&pt, None, false, false, false, Some(&h));
        assert!(!state.enabled);
        assert!(state.checked);
        assert_eq!(state.text, "Terminal interativo (servidor externo)");
    }

    #[test]
    fn resolves_unavailable_pty_as_disabled_with_reason() {
        let pt = Tr::for_locale("pt-BR");
        let h = health(false, false, Some("node-pty não instalado"));
        let state = resolve_pty_menu_state(&pt, None, true, false, false, Some(&h));
        assert!(!state.enabled);
        assert!(!state.checked);
        assert_eq!(state.text, "Terminal interativo (indisponível)");
        assert_eq!(
            state.unavailable_reason.as_deref(),
            Some("node-pty não instalado")
        );

        // Quando já estava ligado em settings.json, permanece habilitado e marcado para permitir desligar.
        let saved_on = resolve_pty_menu_state(&pt, None, true, true, false, Some(&h));
        assert!(saved_on.enabled);
        assert!(saved_on.checked);
        assert_eq!(saved_on.text, "Terminal interativo (indisponível)");
        assert_eq!(
            saved_on.unavailable_reason.as_deref(),
            Some("node-pty não instalado")
        );
    }

    #[test]
    fn resolves_managed_available_state_as_controllable() {
        let pt = Tr::for_locale("pt-BR");
        let h = health(false, true, None);
        let off = resolve_pty_menu_state(&pt, None, true, false, false, Some(&h));
        assert!(off.enabled);
        assert!(!off.checked);
        assert_eq!(off.text, "Terminal interativo");
        assert!(off.unavailable_reason.is_none());

        let restarting = resolve_pty_menu_state(&pt, None, true, true, true, Some(&h));
        assert!(!restarting.enabled);
        assert!(restarting.checked);
    }

    #[test]
    fn resolves_restart_as_disabled_only_with_a_responding_external_server() {
        let pt = Tr::for_locale("pt-BR");
        let h = health(false, true, None);

        // Servidor gerenciado pelo app: reinício habilitado e com o texto normal.
        let managed = resolve_restart_menu_state(&pt, true, Some(&h));
        assert!(managed.enabled);
        assert_eq!(managed.text, "Reiniciar servidor");

        // Servidor externo respondendo: item desabilitado, com o motivo no texto.
        let external = resolve_restart_menu_state(&pt, false, Some(&h));
        assert!(!external.enabled);
        assert_eq!(external.text, "Reiniciar servidor (servidor externo)");

        // Nenhum servidor (falha ao iniciar ou o externo caiu): habilitado, para tentar subir o do app.
        let none = resolve_restart_menu_state(&pt, false, None);
        assert!(none.enabled);
        assert_eq!(none.text, "Reiniciar servidor");

        // `/api/health` respondendo sem `ok` conta como nenhum servidor, como em `check_health`.
        let not_ok = HealthStatus { ok: false, ..h };
        assert!(resolve_restart_menu_state(&pt, false, Some(&not_ok)).enabled);
    }
}
