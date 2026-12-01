//! Wrapper desktop do Habblaud em Tauri v2:
//! - garante instância única (`tauri-plugin-single-instance`);
//! - sobe e acompanha o servidor local `node dist/server/index.js` (`server.rs`);
//! - mantém o app vivo em segundo plano com ícone na bandeja (*close-to-tray*, `tray.rs`);
//! - permite iniciar com o sistema (`tauri-plugin-autostart`) e envia notificações nativas.

mod i18n;
mod server;
mod tray;

use server::{ManagedServer, ServerPaths};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use tauri::{Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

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
            WebviewWindowBuilder::from_config(app.handle(), &win_config)?
                .initialization_script(i18n::splash_script(&i18n::tr()))
                .build()?;

            let resource_dir = app.path().resource_dir().ok();
            let paths = ServerPaths::resolve(resource_dir.as_deref())
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::NotFound, msg))?;
            let server = ManagedServer::new(paths);

            if let Ok(mut guard) = managed_holder.lock() {
                *guard = Some(server.clone());
            }

            tray::setup_tray(app.handle(), server.clone(), shutdown.clone())?;

            // Sobe o servidor em segundo plano e redireciona a WebView assim que `/api/health` responder.
            let handle = app.handle().clone();
            thread::spawn(move || match server.ensure_started() {
                Ok(()) => {
                    if let Some(win) = handle.get_webview_window("main") {
                        if let Ok(url) = server.app_url().parse::<tauri::Url>() {
                            let _ = win.navigate(url);
                        }
                    }
                }
                Err(err) => {
                    eprintln!("[habblaud-desktop] {err}");
                    if let Some(win) = handle.get_webview_window("main") {
                        if let Ok(msg) = serde_json::to_string(&err) {
                            let js = format!(
                                "(() => {{ const el = document.querySelector('.sub'); if (el) {{ el.textContent = {msg}; el.style.color = '#f07178'; }}\n\
                                 const dot = document.querySelector('.dot'); if (dot) {{ dot.style.animation = 'none'; dot.style.background = '#f07178'; }} }})();"
                            );
                            let _ = win.eval(&js);
                        }
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // Fechar a janela esconde para a bandeja, mantendo o servidor e os hooks ativos em segundo plano.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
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
