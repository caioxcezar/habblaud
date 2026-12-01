// Grava src-tauri/locales.json com os textos do aplicativo desktop em todos os idiomas (shared/desktop.ts).
// Uso: npm run desktop:strings (depois de mudar um texto em shared/desktop.ts ou uma tradução dele).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_LOCALES_FILE, desktopLocalesJson } from '../shared/desktop';

const file = join(import.meta.dirname, '..', DESKTOP_LOCALES_FILE);
writeFileSync(file, desktopLocalesJson());
console.log(`gravado: ${DESKTOP_LOCALES_FILE}`);
