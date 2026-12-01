//! Ícone na bandeja do sistema (*system tray*), menu contextual, autostart e monitor em segundo
//! plano de `/api/mod/summary` para atualizar o status e avisar quando algum agente precisar de você.

use crate::i18n::tr;
use crate::server::{fetch_summary, format_tray_status, format_tray_tooltip, ManagedServer};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "habblaud-tray";
const MENU_OPEN: &str = "open";
const MENU_STATUS: &str = "status";
const MENU_AUTOSTART: &str = "autostart";
const MENU_RESTART: &str = "restart";
const MENU_QUIT: &str = "quit";
const SUMMARY_POLL_INTERVAL: Duration = Duration::from_secs(5);

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn setup_tray(
    app: &AppHandle,
    server: ManagedServer,
    shutdown: Arc<AtomicBool>,
) -> tauri::Result<()> {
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
    let restart_item =
        MenuItem::with_id(app, MENU_RESTART, t.get("menuRestart"), true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, t.get("menuQuit"), true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &status_item,
            &PredefinedMenuItem::separator(app)?,
            &autostart_item,
            &restart_item,
            &PredefinedMenuItem::separator(app)?,
            &quit_item,
        ],
    )?;

    let server_for_menu = server.clone();
    let shutdown_for_menu = shutdown.clone();
    let autostart_item_for_menu = autostart_item.clone();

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
            MENU_RESTART => {
                let srv = server_for_menu.clone();
                let handle = app.clone();
                thread::spawn(move || {
                    if srv.restart().is_ok() {
                        if let Some(win) = handle.get_webview_window("main") {
                            if let Ok(url) = srv.app_url().parse::<tauri::Url>() {
                                let _ = win.navigate(url);
                            }
                        }
                    }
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

    // Monitor em segundo plano: mantém o tooltip/status atualizados e notifica novos pedidos quando a janela está oculta.
    let handle = app.clone();
    let port = server.port();
    thread::spawn(move || {
        let mut seen_waiting: HashSet<String> = HashSet::new();
        while !shutdown.load(Ordering::SeqCst) {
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

    Ok(())
}
