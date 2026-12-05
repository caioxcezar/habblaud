//! Ciclo de vida do servidor local do Habblaud (`node dist/server/index.js`) e consultas HTTP
//! mínimas em `127.0.0.1` (`/api/health` e `/api/mod/summary`) sem dependências extras de HTTP.

use crate::i18n::{tr, Tr};
use serde::Deserialize;
use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 4747;
const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(150);
const HTTP_TIMEOUT: Duration = Duration::from_millis(1_500);

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct HealthStatus {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub pty: bool,
    #[serde(rename = "ptyAvailable", default)]
    pub pty_available: bool,
    #[serde(rename = "ptyReason", default)]
    pub pty_reason: Option<String>,
}

/// Mesma regra de `isTruthy` em `server/config.ts`.
pub fn is_truthy(v: &str) -> bool {
    matches!(
        v.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "sim" | "on"
    )
}

/// Interpreta um valor opcional de `HABBLAUD_PTY`: vazio ou ausente = `None` (a escolha da bandeja vale).
pub fn parse_env_pty(raw: Option<&str>) -> Option<bool> {
    let val = raw?.trim();
    if val.is_empty() {
        None
    } else {
        Some(is_truthy(val))
    }
}

/// Se `HABBLAUD_PTY` já está definido no ambiente do processo desktop, o ambiente manda.
pub fn env_pty_override() -> Option<bool> {
    parse_env_pty(env::var("HABBLAUD_PTY").ok().as_deref())
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ModWaitingAgent {
    pub id: String,
    pub name: String,
    pub room: String,
    #[serde(rename = "waitingFor", default)]
    pub waiting_for: String,
    #[serde(default)]
    pub answerable: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ModSummary {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub agents: usize,
    #[serde(default)]
    pub working: usize,
    #[serde(default)]
    pub waiting: Vec<ModWaitingAgent>,
}

#[derive(Debug, Clone)]
pub struct ServerPaths {
    /// Pasta raiz contendo `dist/server/index.js`, `dist/client/` e `package.json`.
    pub root_dir: PathBuf,
    pub entry_script: PathBuf,
    pub port: u16,
}

impl ServerPaths {
    pub fn resolve(resource_dir: Option<&Path>) -> Result<Self, String> {
        let port = env::var("HABBLAUD_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(DEFAULT_PORT);

        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(res) = resource_dir {
            candidates.push(res.to_path_buf());
        }
        if let Ok(cwd) = env::current_dir() {
            candidates.push(cwd.clone());
            if let Some(parent) = cwd.parent() {
                candidates.push(parent.to_path_buf());
            }
        }
        if let Ok(exe) = env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.to_path_buf());
                if let Some(p) = dir.parent() {
                    candidates.push(p.to_path_buf());
                }
            }
        }

        for root in candidates {
            let entry = root.join("dist").join("server").join("index.js");
            if entry.is_file() {
                return Ok(Self {
                    root_dir: root,
                    entry_script: entry,
                    port,
                });
            }
        }

        Err(tr().get("errorDistMissing"))
    }

    pub fn app_url(&self) -> String {
        format!("http://127.0.0.1:{}/?app=1", self.port)
    }
}

struct ServerState {
    child: Option<Child>,
    /// Escolha opt-in salva na bandeja (só vale quando `HABBLAUD_PTY` não está definido no ambiente).
    pty_enabled: bool,
}

#[derive(Clone)]
pub struct ManagedServer {
    paths: ServerPaths,
    state: Arc<Mutex<ServerState>>,
}

impl ManagedServer {
    pub fn new(paths: ServerPaths, pty_enabled: bool) -> Self {
        Self {
            paths,
            state: Arc::new(Mutex::new(ServerState {
                child: None,
                pty_enabled,
            })),
        }
    }

    pub fn port(&self) -> u16 {
        self.paths.port
    }

    pub fn app_url(&self) -> String {
        self.paths.app_url()
    }

    pub fn is_owned(&self) -> bool {
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        // try_wait preserva o status de saída para o diagnóstico durante o startup.
        guard
            .child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    pub fn pty_enabled(&self) -> bool {
        self.state.lock().map(|g| g.pty_enabled).unwrap_or(false)
    }

    pub fn set_pty_enabled(&self, enabled: bool) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pty_enabled = enabled;
        }
    }

    /// Garante que há um servidor Habblaud respondendo em `127.0.0.1:<port>`.
    /// Se já existir um rodando, reaproveita-o sem duplicar o processo.
    pub fn ensure_started(&self) -> Result<(), String> {
        if check_health(self.paths.port) {
            return Ok(());
        }
        self.spawn_and_wait()
    }

    /// Reinicia o servidor gerenciado (ou sobe um novo se o anterior caiu).
    pub fn restart(&self) -> Result<(), String> {
        self.stop();
        thread::sleep(Duration::from_millis(200));
        self.ensure_started()
    }

    fn spawn_and_wait(&self) -> Result<(), String> {
        let node_bin = find_node_bin().ok_or_else(|| tr().get("errorNodeMissing"))?;

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&self.paths.entry_script)
            .current_dir(&self.paths.root_dir)
            .env("HABBLAUD_HOST", "127.0.0.1")
            .env("HABBLAUD_PORT", self.paths.port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        scrub_appimage_env(&mut cmd);
        // No Windows, o app é de janela (sem console): sem esta flag, o node.exe abriria uma janela de console própria,
        // e fechá-la derrubaria o servidor.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        // HABBLAUD_PTY: o ambiente manda se já estiver definido; caso contrário, segue a caixa opt-in da
        // bandeja (desligada por padrão; ver o aviso em "Privacidade e segurança" no README).
        if env_pty_override().is_none() {
            if self.pty_enabled() {
                cmd.env("HABBLAUD_PTY", "1");
            } else {
                cmd.env_remove("HABBLAUD_PTY");
            }
        }

        let child = cmd
            .spawn()
            .map_err(|e| tr().fmt("errorSpawn", &[&node_bin.display(), &e]))?;

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "Mutex do servidor corrompido")?;
            guard.child = Some(child);
        }

        let deadline = Instant::now() + HEALTH_TIMEOUT;
        while Instant::now() < deadline {
            if check_health(self.paths.port) {
                return Ok(());
            }
            // Falha rápida se o processo já encerrou.
            if let Ok(mut guard) = self.state.lock() {
                if let Some(child) = guard.child.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        guard.child = None;
                        return Err(tr().fmt("errorExited", &[&status]));
                    }
                }
            }
            thread::sleep(HEALTH_POLL_INTERVAL);
        }

        self.stop();
        Err(tr().fmt(
            "errorTimeout",
            &[
                &format!("http://127.0.0.1:{}", self.paths.port),
                &HEALTH_TIMEOUT.as_secs(),
            ],
        ))
    }

    /// Encerra o processo Node se ele foi iniciado por este aplicativo.
    pub fn stop(&self) {
        let mut child = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            guard.child.take()
        };

        if let Some(ref mut proc) = child {
            if matches!(proc.try_wait(), Ok(Some(_))) {
                return;
            }
            #[cfg(unix)]
            {
                let pid = proc.id().to_string();
                let _ = Command::new("kill")
                    .args(["-TERM", &pid])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let wait_until = Instant::now() + Duration::from_secs(2);
                while Instant::now() < wait_until {
                    if matches!(proc.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
            }
            let _ = proc.kill();
            let _ = proc.wait();
        }
    }
}

/// Procura o executável `node`: `HABBLAUD_NODE_BIN`, `PATH`, caminhos padrão e shell de login (nvm/fnm/mise).
pub fn find_node_bin() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("HABBLAUD_NODE_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    if let Some(path_var) = env::var_os("PATH") {
        let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    for fixed in [
        "/usr/local/bin/node",
        "/opt/homebrew/bin/node",
        "/usr/bin/node",
    ] {
        let p = PathBuf::from(fixed);
        if p.is_file() {
            return Some(p);
        }
    }

    #[cfg(unix)]
    {
        let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let mut cmd = Command::new(shell);
        cmd.args(["-lc", "command -v node"])
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        scrub_appimage_env(&mut cmd);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let p = PathBuf::from(s);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }

    None
}

/// Remove caminhos de dentro do AppImage (`APPDIR`) de `LD_LIBRARY_PATH` ao lançar processos
/// externos (`node`, shell de login), evitando que binários do sistema carreguem bibliotecas mais
/// antigas empacotadas no AppImage (ex.: `libnghttp2`, `libssl`, `libstdc++`).
fn scrub_appimage_env(cmd: &mut Command) {
    #[cfg(unix)]
    {
        let Some(appdir) = env::var_os("APPDIR").filter(|v| !v.is_empty()) else {
            return;
        };
        let Some(ld) = env::var_os("LD_LIBRARY_PATH") else {
            return;
        };
        match strip_appdir_from_path_list(Path::new(&appdir), &ld) {
            Some(cleaned) => {
                cmd.env("LD_LIBRARY_PATH", cleaned);
            }
            None => {
                cmd.env_remove("LD_LIBRARY_PATH");
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

#[cfg(unix)]
fn strip_appdir_from_path_list(
    appdir: &Path,
    raw: &std::ffi::OsStr,
) -> Option<std::ffi::OsString> {
    let kept: Vec<PathBuf> = env::split_paths(raw)
        .filter(|p| !p.as_os_str().is_empty() && !p.starts_with(appdir))
        .collect();
    if kept.is_empty() {
        None
    } else {
        env::join_paths(kept).ok()
    }
}

/// GET HTTP/1.1 simples em `127.0.0.1:<port><path>` (somente loopback).
pub fn http_get_local(port: u16, path: &str) -> Result<String, String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|e| format!("Endereço inválido: {e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, HTTP_TIMEOUT)
        .map_err(|e| format!("Conexão recusada: {e}"))?;
    let _ = stream.set_read_timeout(Some(HTTP_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HTTP_TIMEOUT));

    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Falha ao enviar GET: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("Falha ao ler resposta: {e}"))?;
    parse_http_body(&raw)
}

pub fn parse_http_body(raw: &[u8]) -> Result<String, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Resposta HTTP incompleta".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&status_code) {
        return Err(format!("HTTP {status_code}"));
    }

    let is_chunked = head.lines().any(|line| {
        let low = line.to_ascii_lowercase();
        low.starts_with("transfer-encoding:") && low.contains("chunked")
    });
    let body_bytes = &raw[split + 4..];
    if is_chunked {
        decode_chunked(body_bytes)
    } else {
        Ok(String::from_utf8_lossy(body_bytes).into_owned())
    }
}

fn decode_chunked(mut data: &[u8]) -> Result<String, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = data.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_hex = String::from_utf8_lossy(&data[..crlf]);
        let size = usize::from_str_radix(size_hex.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| "Chunk HTTP inválido".to_string())?;
        data = &data[crlf + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size {
            return Err("Chunk HTTP truncado".to_string());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

pub fn fetch_health(port: u16) -> Option<HealthStatus> {
    let body = http_get_local(port, "/api/health").ok()?;
    serde_json::from_str::<HealthStatus>(&body).ok()
}

pub fn check_health(port: u16) -> bool {
    fetch_health(port).map(|h| h.ok).unwrap_or(false)
}

pub fn fetch_summary(port: u16) -> Option<ModSummary> {
    let body = http_get_local(port, "/api/mod/summary").ok()?;
    serde_json::from_str::<ModSummary>(&body).ok()
}

/// Linha curta de status para o menu da bandeja.
pub fn format_tray_status(summary: &ModSummary, t: &Tr) -> String {
    let waiting = summary.waiting.len();
    if waiting == 1 {
        let a = &summary.waiting[0];
        return t.fmt("statusWaitingOne", &[&a.name, &a.room]);
    }
    if waiting > 1 {
        return t.fmt("statusWaitingMany", &[&waiting]);
    }
    let agents = summary.agents;
    if agents == 0 {
        t.get("statusEmpty")
    } else if summary.working > 0 {
        let id = if agents == 1 {
            "statusWorkingOne"
        } else {
            "statusWorkingMany"
        };
        t.fmt(id, &[&summary.working, &agents])
    } else {
        let id = if agents == 1 {
            "statusIdleOne"
        } else {
            "statusIdleMany"
        };
        t.fmt(id, &[&agents])
    }
}

/// Dica (tooltip) do ícone na bandeja.
pub fn format_tray_tooltip(summary: &ModSummary, t: &Tr) -> String {
    format!("Habblaud — {}", format_tray_status(summary, t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn restart_menu_recognizes_external_server_after_managed_child_exits() {
        use crate::tray::resolve_restart_menu_state;

        let server = ManagedServer::new(
            ServerPaths {
                root_dir: PathBuf::new(),
                entry_script: PathBuf::new(),
                port: DEFAULT_PORT,
            },
            false,
        );
        let child = Command::new("sh")
            .args(["-c", "read -r line"])
            .stdin(Stdio::piped())
            .spawn()
            .expect("start child");
        server.state.lock().unwrap().child = Some(child);

        let health = serde_json::from_str(r#"{"ok":true}"#).unwrap();
        let t = Tr::for_locale("en");
        assert!(resolve_restart_menu_state(&t, server.is_owned(), Some(&health)).enabled);

        // wait fecha o stdin, liberando o filho, e try_wait ainda consegue ler o status.
        server
            .state
            .lock()
            .unwrap()
            .child
            .as_mut()
            .unwrap()
            .wait()
            .unwrap();
        assert!(!resolve_restart_menu_state(&t, server.is_owned(), Some(&health)).enabled);
        assert!(resolve_restart_menu_state(&t, server.is_owned(), None).enabled);
    }

    #[test]
    fn parses_plain_and_chunked_http() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        assert_eq!(parse_http_body(plain).unwrap(), "{\"ok\":true}");

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        assert_eq!(parse_http_body(chunked).unwrap(), "{\"ok\":true}");

        let err = b"HTTP/1.1 503 Service Unavailable\r\n\r\nerr";
        assert!(parse_http_body(err).is_err());
    }

    #[test]
    fn formats_summary_status_lines() {
        let pt = Tr::for_locale("pt-BR");
        let empty = ModSummary {
            version: "1.0.3".into(),
            agents: 0,
            working: 0,
            waiting: vec![],
        };
        assert_eq!(format_tray_status(&empty, &pt), "Escritório vazio");

        let busy = ModSummary {
            version: "1.0.3".into(),
            agents: 3,
            working: 2,
            waiting: vec![],
        };
        assert_eq!(format_tray_status(&busy, &pt), "2 trabalhando · 3 agentes");

        let waiting_one = ModSummary {
            version: "1.0.3".into(),
            agents: 2,
            working: 1,
            waiting: vec![ModWaitingAgent {
                id: "a1".into(),
                name: "Marina".into(),
                room: "habblaud".into(),
                waiting_for: "aprovar uma permissão".into(),
                answerable: true,
            }],
        };
        assert_eq!(
            format_tray_status(&waiting_one, &pt),
            "✋ Marina (habblaud) precisa de você"
        );
        assert_eq!(
            format_tray_tooltip(&waiting_one, &pt),
            "Habblaud — ✋ Marina (habblaud) precisa de você"
        );

        let en = Tr::for_locale("en");
        assert_eq!(
            format_tray_status(&waiting_one, &en),
            "✋ Marina (habblaud) needs you"
        );
        assert_eq!(format_tray_status(&busy, &en), "2 working · 3 agents");
        let one_idle = ModSummary {
            agents: 1,
            working: 0,
            ..empty.clone()
        };
        assert_eq!(format_tray_status(&one_idle, &en), "1 agent idle");
        assert_eq!(format_tray_status(&one_idle, &pt), "1 agente à toa");
    }

    #[cfg(unix)]
    #[test]
    fn strips_appdir_entries_from_ld_library_path() {
        use std::ffi::OsStr;
        let appdir = Path::new("/tmp/.mount_Habbla123");

        assert_eq!(
            strip_appdir_from_path_list(
                appdir,
                OsStr::new("/tmp/.mount_Habbla123/usr/lib:/tmp/.mount_Habbla123/usr/lib/x86_64-linux-gnu")
            ),
            None
        );
        assert_eq!(
            strip_appdir_from_path_list(
                appdir,
                OsStr::new("/tmp/.mount_Habbla123/usr/lib:/opt/custom/lib:/tmp/.mount_Habbla1234/usr/lib")
            ),
            Some(std::ffi::OsString::from(
                "/opt/custom/lib:/tmp/.mount_Habbla1234/usr/lib"
            ))
        );
    }

    #[test]
    fn parses_env_pty_like_server() {
        assert_eq!(parse_env_pty(None), None);
        assert_eq!(parse_env_pty(Some("")), None);
        assert_eq!(parse_env_pty(Some("   ")), None);
        assert_eq!(parse_env_pty(Some("1")), Some(true));
        assert_eq!(parse_env_pty(Some("TRUE")), Some(true));
        assert_eq!(parse_env_pty(Some("sim")), Some(true));
        assert_eq!(parse_env_pty(Some("on")), Some(true));
        assert_eq!(parse_env_pty(Some("0")), Some(false));
        assert_eq!(parse_env_pty(Some("false")), Some(false));
    }

    #[test]
    fn parses_health_status_with_pty_availability() {
        let json = r#"{"ok":true,"pty":false,"ptyAvailable":false,"ptyReason":"node-pty não instalado"}"#;
        let h: HealthStatus = serde_json::from_str(json).expect("health");
        assert!(h.ok);
        assert!(!h.pty);
        assert!(!h.pty_available);
        assert_eq!(h.pty_reason.as_deref(), Some("node-pty não instalado"));

        let legacy: HealthStatus = serde_json::from_str(r#"{"ok":true}"#).expect("legacy");
        assert!(legacy.ok);
        assert!(!legacy.pty);
        assert!(!legacy.pty_available);
        assert!(legacy.pty_reason.is_none());
    }
}
