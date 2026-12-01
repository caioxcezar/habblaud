// Uso do Antigravity pelo `agy -p /usage --output-format json`: achar o binário, ler a saída (formato real do agy
// 1.5.20) e o poller (uma execução por vez, grava o arquivo que a fonte lê, nunca derruba nada).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { usageFromAntigravity } from '../../accounts/usage';
import { setQuiet } from '../../log';
import { tempDir } from '../../test/fixtures';
import { AgyUsagePoller, DEFAULT_POLL_S, findAgyBin, parseAgyUsage, USAGE_ARGS, usagePollSeconds } from './usage-cli';

setQuiet(true);
let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const NOW = Date.parse('2026-12-01T03:20:00Z');

/** Saída real do agy 1.5.20 (descrições encurtadas). */
const REAL = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-03T13:41:02Z\n',
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'x', window: 'weekly', remaining_fraction: 0.001313833286985755, reset_time: '2026-12-03T13:41:02Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', description: 'y', window: '5h', remaining_fraction: 0.9438589811325073, reset_time: '2026-12-01T05:39:47Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
});

describe('parseAgyUsage', () => {
  it('saída real: só id, restante e renovação de cada cota, mais o nome dos grupos', () => {
    expect(parseAgyUsage(REAL, NOW)).toEqual({
      fetchedAt: NOW,
      quota: {
        'gemini-weekly': { remaining_fraction: 0.001313833286985755, reset_time: '2026-12-03T13:41:02Z' },
        'gemini-5h': { remaining_fraction: 0.9438589811325073, reset_time: '2026-12-01T05:39:47Z' },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      },
      groupNames: { gemini: 'Gemini Models', '3p': 'Claude and GPT models' },
    });
  });

  it('nada das descrições nem da resposta em texto vai para o arquivo', () => {
    expect(JSON.stringify(parseAgyUsage(REAL, NOW))).not.toMatch(/description|Within each group|Neon|Opus|response/);
  });

  it('vira o mesmo uso que o statusline: 5 h e semana do Gemini, Claude/GPT no balão', () => {
    const body = parseAgyUsage(REAL, NOW)!;
    const u = usageFromAntigravity(body.quota, body.fetchedAt, body.groupNames)!;
    expect(u.labels).toEqual({ sevenDay: 'Gemini' });
    expect(u.fiveHour!.utilization).toBeCloseTo(5.61, 1);
    expect(u.sevenDay!.utilization).toBeCloseTo(99.87, 1);
    expect(u.extra!.map((e) => e.label)).toEqual(['Claude/GPT', 'Claude/GPT']);
  });

  it('grupo desconhecido usa o nome que o agy deu', () => {
    const u = usageFromAntigravity({ 'novo-weekly': { remaining_fraction: 0.5 }, 'gemini-weekly': { remaining_fraction: 1 } }, NOW, { novo: 'Modelos Novos' })!;
    expect(u.extra![0].label).toBe('Modelos Novos');
  });

  it('aceita aviso antes do JSON; recusa outro comando, JSON quebrado e cota sem número', () => {
    expect(parseAgyUsage(`aviso: atualização disponível\n${REAL}\n`, NOW)?.quota['gemini-5h']).toBeDefined();
    expect(parseAgyUsage(JSON.stringify({ command: { name: 'help', data: { groups: [] } } }), NOW)).toBeUndefined();
    expect(parseAgyUsage('{ quebrado', NOW)).toBeUndefined();
    expect(parseAgyUsage('', NOW)).toBeUndefined();
    expect(parseAgyUsage(JSON.stringify({ command: { name: 'usage', data: { groups: [{ name: 'X', buckets: [{ id: 'x-5h', remaining_fraction: 'muito' }] }] } } }), NOW)).toBeUndefined();
  });
});

describe('findAgyBin e HABBLAUD_AGY_USAGE_POLL', () => {
  const yes = (set: string[]) => (p: string) => set.includes(p);

  it('HABBLAUD_AGY_BIN manda (e se não existe, não acha nada)', () => {
    expect(findAgyBin({ HABBLAUD_AGY_BIN: '/opt/agy' }, '/h', yes(['/opt/agy']), 'linux')).toBe('/opt/agy');
    expect(findAgyBin({ HABBLAUD_AGY_BIN: '/opt/agy', PATH: '/usr/bin' }, '/h', yes(['/usr/bin/agy']), 'linux')).toBeUndefined();
  });

  it('PATH primeiro, depois o lugar do instalador oficial', () => {
    expect(findAgyBin({ PATH: '/a:/b' }, '/h', yes([join('/b', 'agy'), join('/h', '.local', 'bin', 'agy')]), 'linux')).toBe(join('/b', 'agy'));
    expect(findAgyBin({ PATH: '/a' }, '/h', yes([join('/h', '.local', 'bin', 'agy')]), 'linux')).toBe(join('/h', '.local', 'bin', 'agy'));
    const win = join('C:\\Users\\ana\\AppData\\Local', 'agy', 'bin', 'agy.exe');
    expect(findAgyBin({ PATH: '', LOCALAPPDATA: 'C:\\Users\\ana\\AppData\\Local' }, 'C:\\Users\\ana', yes([win]), 'win32')).toBe(win);
    expect(findAgyBin({ PATH: '' }, '/h', () => false, 'linux')).toBeUndefined();
  });

  it('intervalo: padrão 5 min, 0 desliga, mínimo de 1 min', () => {
    expect(usagePollSeconds({})).toBe(DEFAULT_POLL_S);
    expect(usagePollSeconds({ HABBLAUD_AGY_USAGE_POLL: '0' })).toBe(0);
    expect(usagePollSeconds({ HABBLAUD_AGY_USAGE_POLL: '10' })).toBe(60);
    expect(usagePollSeconds({ HABBLAUD_AGY_USAGE_POLL: '600' })).toBe(600);
    expect(usagePollSeconds({ HABBLAUD_AGY_USAGE_POLL: 'muito' })).toBe(DEFAULT_POLL_S);
  });
});

describe('AgyUsagePoller', () => {
  function setup(run: (bin: string, args: string[]) => Promise<string>) {
    const t = tempDir('habblaud-agypoll-');
    cleanups.push(t.cleanup);
    const file = join(t.dir, 'usage', 'antigravity-quota.json');
    const poller = new AgyUsagePoller({ bin: '/x/agy', file, pollMs: 60_000, now: () => NOW, run });
    cleanups.unshift(() => poller.stop());
    return { file, poller };
  }

  it('roda `agy -p /usage --output-format json` e grava o arquivo que a fonte lê', async () => {
    const calls: string[][] = [];
    const { file, poller } = setup(async (bin, args) => {
      calls.push([bin, ...args]);
      return REAL;
    });
    expect(await poller.runOnce()).toBe(true);
    expect(calls).toEqual([['/x/agy', ...USAGE_ARGS]]);
    expect(USAGE_ARGS.slice(0, 4)).toEqual(['-p', '/usage', '--output-format', 'json']);
    expect(JSON.parse(readFileSync(file, 'utf8')).quota['gemini-5h'].remaining_fraction).toBeCloseTo(0.9439, 3);
  });

  it('uma execução por vez: a segunda chamada enquanto a primeira roda não faz nada', async () => {
    let release!: (s: string) => void;
    let n = 0;
    const { poller } = setup(
      () =>
        new Promise<string>((ok) => {
          n++;
          release = ok;
        }),
    );
    const first = poller.runOnce();
    expect(await poller.runOnce()).toBe(false);
    release(REAL);
    expect(await first).toBe(true);
    expect(n).toBe(1);
  });

  it('falha ou saída sem cotas não grava nem rejeita (a última leitura fica)', async () => {
    const { file, poller } = setup(async () => {
      throw new Error('agy morreu');
    });
    expect(await poller.runOnce()).toBe(false);
    expect(existsSync(file)).toBe(false);
    const other = setup(async () => '{"command":{"name":"usage","data":{"groups":[]}}}');
    expect(await other.poller.runOnce()).toBe(false);
    expect(existsSync(other.file)).toBe(false);
  });

  it('depois de parar não grava mais', async () => {
    const { file, poller } = setup(async () => REAL);
    poller.stop();
    expect(await poller.runOnce()).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
});
