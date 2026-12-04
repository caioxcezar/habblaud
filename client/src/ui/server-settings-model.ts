// Configurações › Servidor: monta as seções do modal a partir da resposta de GET /api/server-settings e do catálogo
// (shared/server-settings.ts). Puro, para testar sem DOM.
import { tr } from '../../../shared/i18n';
import {
  SERVER_SETTING_GROUPS,
  serverSettingDef,
  type ServerSettingGroup,
  type ServerSettingSource,
  type ServerSettingsResponse,
} from '../../../shared/server-settings';

export interface ServerSettingRow {
  name: string;
  desc: string;
  /** O que aparece como valor. */
  value: string;
  /** O valor é literal (caminho, número, endereço): vai em fonte monoespaçada. */
  literal: boolean;
  source: ServerSettingSource;
  secret: boolean;
  editable?: true;
  /** A linha para definir a variável, pronta para copiar (segredos saem vazios). */
  line: string;
}

export interface ServerSettingSection {
  id: ServerSettingGroup;
  title: string;
  rows: ServerSettingRow[];
}

export function serverSettingSections(resp: ServerSettingsResponse, filter = '', keepEditable = false): ServerSettingSection[] {
  const q = filter.trim().toLowerCase();
  const rows = new Map<ServerSettingGroup, ServerSettingRow[]>();
  for (const v of resp.settings) {
    const def = serverSettingDef(v.name);
    // Variável que esta página não conhece (servidor mais novo): fica de fora.
    if (!def) continue;
    const secret = !!def.secret;
    const literal = !secret && v.value !== undefined;
    const value = secret ? (v.set ? tr('definido (valor oculto)') : tr('não definido')) : (v.value ?? def.def());
    const row: ServerSettingRow = {
      name: def.name,
      desc: def.desc(),
      value,
      literal,
      source: v.source,
      secret,
      ...(def.editable ? { editable: true } : {}),
      line: `${def.name}=${secret || v.value === undefined ? '' : v.value}`,
    };
    if (q && !(keepEditable && row.editable) && !`${row.name} ${row.desc} ${row.value}`.toLowerCase().includes(q)) continue;
    const list = rows.get(def.group) ?? [];
    list.push(row);
    rows.set(def.group, list);
  }
  return SERVER_SETTING_GROUPS.filter((g) => rows.has(g.id)).map((g) => ({ id: g.id, title: g.title(), rows: rows.get(g.id)! }));
}

/** O aviso no topo do modal: como mudar uma variável. */
export function serverSettingsIntro(docker: boolean): string {
  return docker
    ? tr('As opções somente leitura são lidas quando o Habblaud inicia. Para mudá-las, edite o .env na pasta do Habblaud e rode npm run docker:up de novo.')
    : tr('As opções somente leitura são lidas quando o Habblaud inicia. Para mudá-las, defina a variável no ambiente e reinicie o Habblaud.');
}
