//! Wrapper desktop do Habblaud em Tauri v2:
//! - garante instância única (`tauri-plugin-single-instance`);
//! - sobe e acompanha o servidor local `node dist/server/index.js` (`server.rs`);
//! - mantém o app vivo em segundo plano com ícone na bandeja (*close-to-tray*, `tray.rs`);
//! - permite iniciar com o sistema (`tauri-plugin-autostart`) e envia notificações nativas.

mod i18n;
mod server;
mod settings;
mod tray;
mod webview;

pub use webview::apply_linux_env_workarounds;

use server::{ManagedServer, ServerPaths};
use settings::DesktopSettings;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, RunEvent, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;
use webview::RecoveryHandle;

fn splash_error_script(err: &str) -> Option<String> {
    let msg = serde_json::to_string(err).ok()?;
    Some(format!(
        "(() => {{\n\
          const apply = () => {{\n\
            const el = document.querySelector('.sub');\n\
            if (el) {{ el.textContent = {msg}; el.style.color = '#f07178'; }}\n\
            const dot = document.querySelector('.dot');\n\
            if (dot) {{ dot.style.animation = 'none'; dot.style.background = '#f07178'; }}\n\
          }};\n\
          if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);\n\
          else apply();\n\
        }})();"
    ))
}

fn show_splash_error(win: &WebviewWindow, err: &str) {
    if let Some(js) = splash_error_script(err) {
        let _ = win.eval(&js);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_on_exit = shutdown.clone();
    let managed_holder: Arc<std::sync::Mutex<Option<ManagedServer>>> =
        Arc::new(std::sync::Mutex::new(None));
    let managed_on_exit = managed_holder.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            // A janela é criada aqui (e não pelo tauri.conf.json) para receber o script que traduz a tela de carregamento.
            let win_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or_else(|| std::io::Error::other("tauri.conf.json sem a janela \"main\""))?;
            let startup_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
            let startup_error_on_load = startup_error.clone();
            let main_window = WebviewWindowBuilder::from_config(app.handle(), &win_config)?
                .initialization_script(i18n::splash_script(&i18n::tr()))
                .on_page_load(move |window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished)
                        && payload.url().host_str() != Some("127.0.0.1")
                    {
                        if let Ok(guard) = startup_error_on_load.lock() {
                            if let Some(err) = guard.as_deref() {
                                show_splash_error(&window, err);
                            }
                        }
                    }
                })
                .build()?;

            let resource_dir = app.path().resource_dir().ok();
            let config_dir = app.path().app_config_dir().ok();
            let desktop_settings = DesktopSettings::load(config_dir.as_deref());
            let paths = ServerPaths::resolve(resource_dir.as_deref())
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::NotFound, msg))?;
            let server = ManagedServer::new(paths, desktop_settings.interactive_terminal);

            let recovery = RecoveryHandle::new(server.app_url(), Arc::new(AtomicBool::new(false)));
            recovery.attach(&main_window);
            app.manage(recovery.clone());

            if let Ok(mut guard) = managed_holder.lock() {
                *guard = Some(server.clone());
            }

            let tray_controls =
                tray::setup_tray(app.handle(), server.clone(), config_dir, shutdown.clone())?;

            // Sobe o servidor em segundo plano e redireciona a WebView assim que `/api/health` responder.
            let handle = app.handle().clone();
            let recovery_on_start = recovery;
            thread::spawn(move || {
                match server.ensure_started() {
                    Ok(()) => {
                        if let Ok(mut guard) = startup_error.lock() {
                            *guard = None;
                        }
                        if let Some(win) = handle.get_webview_window("main") {
                            if let Ok(url) = server.app_url().parse::<tauri::Url>() {
                                if win.navigate(url).is_ok() {
                                    recovery_on_start.mark_server_ready();
                                }
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[habblaud-desktop] {err}");
                        if let Ok(mut guard) = startup_error.lock() {
                            *guard = Some(err.clone());
                        }
                        if let Some(win) = handle.get_webview_window("main") {
                            show_splash_error(&win, &err);
                        }
                    }
                }
                tray_controls.sync(&server);
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Fechar a janela esconde para a bandeja, mantendo o servidor e os hooks ativos em segundo plano.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            // Ao recuperar foco no Linux (Wayland/Hyprland/X11), força repintura da WebView.
            WindowEvent::Focused(true) => {
                let app = window.app_handle();
                if let (Some(wv), Some(recovery)) = (
                    app.get_webview_window(window.label()),
                    app.try_state::<RecoveryHandle>(),
                ) {
                    recovery.on_focus(&wv);
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| panic!("{}: {e}", i18n::tr().get("errorInit")));

    app.run(move |_handle, event| {
        if let RunEvent::Exit = event {
            shutdown_on_exit.store(true, Ordering::SeqCst);
            if let Ok(guard) = managed_on_exit.lock() {
                if let Some(srv) = guard.as_ref() {
                    srv.stop();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splash_error_script_waits_for_dom_and_escapes_message() {
        let js = splash_error_script("Erro: \"node\" não encontrado").unwrap();
        assert!(js.contains("document.readyState === 'loading'"));
        assert!(js.contains("DOMContentLoaded"));
        assert!(js.contains(r#"\"node\""#));
    }
}
