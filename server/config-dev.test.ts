import { describe, expect, it } from 'vitest';
import { devListenHost, loadConfig, terminalOffReason } from './config';

describe('devListenHost: o modo dev só abre na rede de propósito', () => {
  it('fora do dev (npm start) o endereço não muda', () => {
    expect(devListenHost({}, '0.0.0.0', false, false)).toEqual({ host: '0.0.0.0' });
    expect(devListenHost({}, '127.0.0.1', false, false)).toEqual({ host: '127.0.0.1' });
  });

  it('dev com loopback: sem mudança e sem aviso', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]']) expect(devListenHost({}, h, true, false)).toEqual({ host: h });
  });

  it('dev com bind aberto e sem opção: fica em 127.0.0.1 e avisa', () => {
    for (const h of ['0.0.0.0', '::', '192.168.0.10', 'meu-pc.local']) {
      const r = devListenHost({}, h, true, false);
      expect(r.host).toBe('127.0.0.1');
      expect(r.warning).toContain('HABBLAUD_DEV_EXPOSE');
    }
    // valores que não ligam a opção não abrem
    for (const v of ['0', 'false', 'off', '']) expect(devListenHost({ HABBLAUD_DEV_EXPOSE: v }, '0.0.0.0', true, false).host).toBe('127.0.0.1');
  });

  it('dev com bind aberto e HABBLAUD_DEV_EXPOSE=1: abre e avisa que o fonte fica exposto', () => {
    const r = devListenHost({ HABBLAUD_DEV_EXPOSE: '1' }, '0.0.0.0', true, false);
    expect(r.host).toBe('0.0.0.0');
    expect(r.warning).toContain('0.0.0.0');
  });

  it('Docker não muda (o container sempre escuta em 0.0.0.0; quem decide é a porta publicada)', () => {
    expect(devListenHost({}, '0.0.0.0', true, true)).toEqual({ host: '0.0.0.0' });
  });

  it('loadConfig: dev com HABBLAUD_HOST=0.0.0.0 escuta em 127.0.0.1, e o terminal segue a escuta efetiva', () => {
    const env = { HABBLAUD_HOST: '0.0.0.0', HABBLAUD_IN_DOCKER: '0', HOME: '/tmp/habblaud-teste' };
    const dev = loadConfig(env, ['node', 'server', '--dev']);
    expect(dev.host).toBe('127.0.0.1');
    expect(dev.devWarning).toBeDefined();
    expect(dev.terminal).toBe(true);
    expect(terminalOffReason(env, dev.host, false)).toBeUndefined();
    const start = loadConfig(env, ['node', 'server']);
    expect(start.host).toBe('0.0.0.0');
    expect(start.devWarning).toBeUndefined();
    expect(start.terminal).toBe(false);
    const exposed = loadConfig({ ...env, HABBLAUD_DEV_EXPOSE: '1' }, ['node', 'server', '--dev']);
    expect(exposed.host).toBe('0.0.0.0');
    expect(exposed.terminal).toBe(false);
    // devExpose (usado também pela porta remota, http/fallback.ts): só no dev e só com a opção
    expect(dev.devExpose).toBe(false);
    expect(exposed.devExpose).toBe(true);
    expect(loadConfig({ ...env, HABBLAUD_DEV_EXPOSE: '1' }, ['node', 'server']).devExpose).toBe(false);
  });
});
