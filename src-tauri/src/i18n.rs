//! Textos do aplicativo desktop no idioma do Habblaud. Os textos e as traduções vêm de `shared/desktop.ts`
//! (via `tr()` e `shared/locales/`); `npm run desktop:strings` grava `locales.json`, embutido aqui.
//! O idioma segue a mesma regra do servidor (`serverLocale` em `shared/i18n.ts`): `HABBLAUD_LANG` vale para
//! qualquer idioma; do sistema (`LC_ALL`, `LC_MESSAGES`, `LANG`) vale francês, espanhol ou português, mas não o
//! inglês; sem nada, português. Assim a bandeja fala a mesma língua do servidor que o app sobe.

use std::collections::HashMap;
use std::env;
use std::sync::OnceLock;

type Dict = HashMap<String, String>;

const LOCALES_JSON: &str = include_str!("../locales.json");
const SOURCE_LOCALE: &str = "pt-BR";

fn all() -> &'static HashMap<String, Dict> {
    static ALL: OnceLock<HashMap<String, Dict>> = OnceLock::new();
    ALL.get_or_init(|| serde_json::from_str(LOCALES_JSON).expect("src-tauri/locales.json inválido"))
}

/// "fr-FR", "fr_CA.UTF-8", "pt", "pt_BR"... -> idioma suportado (como `normalizeLocale`).
pub fn normalize_locale(v: &str) -> Option<&'static str> {
    let s = v.trim().to_ascii_lowercase().replacen('_', "-", 1);
    let is = |code: &str| s == code || s.starts_with(&format!("{code}-"));
    if s.is_empty() {
        None
    } else if is("fr") {
        Some("fr")
    } else if is("pt") {
        Some("pt-BR")
    } else if is("en") {
        Some("en")
    } else if is("es") {
        Some("es")
    } else {
        None
    }
}

/// Mesma regra de `serverLocale`, a partir de uma função que lê a variável de ambiente.
pub fn detect_locale(get: impl Fn(&str) -> Option<String>) -> &'static str {
    if let Some(own) = get("HABBLAUD_LANG").as_deref().and_then(normalize_locale) {
        return own;
    }
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(n) = get(var).as_deref().and_then(normalize_locale) {
            if n != "en" {
                return n;
            }
        }
    }
    SOURCE_LOCALE
}

/// Os textos de um idioma, com volta ao português para o que faltar.
#[derive(Clone, Copy)]
pub struct Tr {
    /// O idioma de fato usado ("pt-BR", "en", "es", "fr").
    pub locale: &'static str,
    dict: &'static Dict,
}

impl Tr {
    pub fn for_locale(locale: &str) -> Self {
        let all = all();
        let (locale, dict) = all
            .get_key_value(locale)
            .or_else(|| all.get_key_value(SOURCE_LOCALE))
            .expect("locales.json sem pt-BR");
        Self { locale, dict }
    }

    /// O texto pelo id de `shared/desktop.ts`; um id desconhecido volta como está (e um teste impede isso).
    pub fn get(&self, id: &str) -> String {
        self.dict
            .get(id)
            .or_else(|| all().get(SOURCE_LOCALE).and_then(|d| d.get(id)))
            .cloned()
            .unwrap_or_else(|| id.to_string())
    }

    /// O texto com as lacunas {0}, {1}... preenchidas na ordem de `args` (a tradução pode reordená-las).
    pub fn fmt(&self, id: &str, args: &[&dyn std::fmt::Display]) -> String {
        let mut s = self.get(id);
        for (i, a) in args.iter().enumerate() {
            s = s.replace(&format!("{{{i}}}"), &a.to_string());
        }
        s
    }
}

/// Script injetado na janela: traduz os `[data-i18n]` da tela de carregamento (src-tauri/splash/) e acerta o `lang`.
/// Não faz nada no escritório em si (127.0.0.1), que escolhe o próprio idioma.
pub fn splash_script(t: &Tr) -> String {
    let strings = serde_json::json!({ "splashOpening": t.get("splashOpening") });
    format!(
        "if (location.hostname !== '127.0.0.1') document.addEventListener('DOMContentLoaded', () => {{\n\
         const s = {strings}; document.documentElement.lang = {lang};\n\
         for (const el of document.querySelectorAll('[data-i18n]')) {{ const v = s[el.dataset.i18n]; if (v) el.textContent = v; }}\n\
         }});",
        lang = serde_json::Value::from(t.locale),
    )
}

/// Os textos do idioma desta máquina (decidido uma vez).
pub fn tr() -> Tr {
    static CURRENT: OnceLock<Tr> = OnceLock::new();
    *CURRENT.get_or_init(|| Tr::for_locale(detect_locale(|k| env::var(k).ok())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| {
            pairs
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn detects_locale_like_the_server() {
        assert_eq!(detect_locale(env_of(&[])), "pt-BR");
        assert_eq!(detect_locale(env_of(&[("LANG", "en_US.UTF-8")])), "pt-BR");
        assert_eq!(detect_locale(env_of(&[("HABBLAUD_LANG", "en")])), "en");
        assert_eq!(detect_locale(env_of(&[("LANG", "fr_CA.UTF-8")])), "fr");
        assert_eq!(
            detect_locale(env_of(&[("LC_ALL", "es_ES.UTF-8"), ("LANG", "fr_FR")])),
            "es"
        );
        assert_eq!(
            detect_locale(env_of(&[("LC_ALL", "C"), ("LANG", "pt_BR.UTF-8")])),
            "pt-BR"
        );
        assert_eq!(
            detect_locale(env_of(&[("HABBLAUD_LANG", "xx"), ("LANG", "fr_FR")])),
            "fr"
        );
    }

    #[test]
    fn every_locale_has_every_id_used_by_the_app() {
        let pt = all().get(SOURCE_LOCALE).expect("pt-BR");
        for loc in ["pt-BR", "en", "es", "fr"] {
            let d = all().get(loc).unwrap_or_else(|| panic!("falta {loc}"));
            for id in pt.keys() {
                assert!(d.contains_key(id), "{loc} sem {id}");
            }
        }
    }

    #[test]
    fn fills_placeholders() {
        let en = Tr::for_locale("en");
        assert_eq!(
            en.fmt("notifyWaitingFor", &[&"Marina", &"approve"]),
            "Marina needs you: approve"
        );
        assert_eq!(Tr::for_locale("xx").get("menuOpen"), "Abrir escritório");
        assert_eq!(Tr::for_locale("xx").locale, "pt-BR");
        assert_eq!(en.locale, "en");
    }
}
