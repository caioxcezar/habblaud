// Leva os turnos do Codex ao auxiliar no host. As duas confirmações mantêm o mesmo contrato do processo local:
// o thread fica conhecido no começo e ocupado até o fim do turno.
import { randomUUID } from 'node:crypto';
import { codexPolicyName, type CodexApprovalPolicy } from '../../shared/permission-options';
import { tr } from '../../shared/i18n';
import { QUEUE_TIMEOUT_MS, THREAD_ID } from '../messages/codex';
import type { Attachment } from './attachments';
import { CODEX_START_TIMEOUT_MS, CODEX_TURN_TIMEOUT_MS, type CodexExecJob } from './codex';
import { cutError, type HeadlessOutcome, type HeadlessRun, type HeadlessStart } from './headless-run';
import { HOST_PRESENCE_MS } from './spawn';

export interface PolledCodexTurn {
  id: string;
  provider: 'codex';
  codexHome: string;
  folder: string;
  prompt: string;
  thread?: string;
  approvalPolicy?: CodexApprovalPolicy;
  fullAccess?: true;
  restorePermissions?: true;
  files: Array<{ name: string; type: string; data: string }>;
}

interface PendingTurn {
  request?: PolledCodexTurn;
  thread?: string;
  started: (result: HeadlessStart) => void;
  finished: (result: HeadlessOutcome) => void;
  active: boolean;
  timeout: NodeJS.Timeout;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export class CodexExecBridge {
  private readonly pending = new Map<string, PendingTurn>();
  private seenAt = -Infinity;
  private supportsPolicy = false;
  private fullAccess = false;

  available(): boolean {
    return Date.now() - this.seenAt < HOST_PRESENCE_MS;
  }

  supportsPermissionChoice(): boolean {
    return this.available() && this.supportsPolicy;
  }

  supportsFullAccess(): boolean {
    return this.supportsPermissionChoice() && this.fullAccess;
  }

  run(job: CodexExecJob, files: readonly Attachment[] = []): HeadlessRun {
    const id = randomUUID();
    let start!: (result: HeadlessStart) => void;
    let finish!: (result: HeadlessOutcome) => void;
    const started = new Promise<HeadlessStart>((resolve) => { start = resolve; });
    const finished = new Promise<HeadlessOutcome>((resolve) => { finish = resolve; });
    const error = tr('o auxiliar do Codex não confirmou a entrega');
    if (!this.available() || (job.approvalPolicy && !this.supportsPolicy) || ((job.fullAccess || job.restorePermissions) && !this.supportsFullAccess())) {
      start({ ok: false, error });
      finish({ ok: false, error, denied: [] });
      return { started, finished };
    }
    const request: PolledCodexTurn = {
      id, provider: 'codex', codexHome: job.codexHome, folder: job.cwd, prompt: job.text,
      ...(job.thread ? { thread: job.thread } : {}),
      ...(job.approvalPolicy ? { approvalPolicy: job.approvalPolicy } : {}),
      ...(job.fullAccess ? { fullAccess: true as const } : {}),
      ...(job.restorePermissions ? { restorePermissions: true as const } : {}),
      files: files.map((f) => ({ name: f.name, type: f.type, data: f.data.toString('base64') })),
    };
    const timeout = setTimeout(() => this.end(id, { ok: false, error, denied: [] }), HOST_PRESENCE_MS).unref();
    this.pending.set(id, { request, thread: job.thread, started: start, finished: finish, active: false, timeout });
    return { started, finished };
  }

  poll(supportsPolicy = false, supportsFullAccess = false): PolledCodexTurn[] {
    this.seenAt = Date.now();
    this.supportsPolicy = supportsPolicy;
    this.fullAccess = supportsFullAccess;
    const turns: PolledCodexTurn[] = [];
    for (const [id, entry] of this.pending) {
      if (!entry.request || (!supportsPolicy && entry.request.approvalPolicy) || ((entry.request.fullAccess || entry.request.restorePermissions) && !this.supportsFullAccess())) continue;
      turns.push(entry.request);
      entry.request = undefined;
      clearTimeout(entry.timeout);
      const startTimeout = CODEX_START_TIMEOUT_MS + HOST_PRESENCE_MS + (entry.thread ? QUEUE_TIMEOUT_MS : 0);
      entry.timeout = setTimeout(() => this.end(id, {
        ok: false, error: tr('o auxiliar do Codex não confirmou a entrega'), denied: [],
      }), startTimeout).unref();
    }
    return turns;
  }

  ack(raw: unknown): void {
    const r = record(raw);
    if (!r || typeof r.id !== 'string') return;
    const id = r.id;
    const entry = this.pending.get(id);
    if (!entry || entry.request || typeof r.ok !== 'boolean') return;
    const error = typeof r.error === 'string' ? cutError(r.error) : undefined;
    if (r.stage === 'started' && !entry.active) {
      if (!r.ok) {
        this.end(id, { ok: false, error, denied: [] });
      } else if (typeof r.thread === 'string' && THREAD_ID.test(r.thread) && (!entry.thread || entry.thread.toLowerCase() === r.thread.toLowerCase())) {
        entry.active = true;
        const approvalPolicy = codexPolicyName(r.approvalPolicy);
        entry.started({ ok: true, id: r.thread, ...(approvalPolicy ? { approvalPolicy } : {}) });
        clearTimeout(entry.timeout);
        entry.timeout = setTimeout(() => this.end(id, {
          ok: false, error: tr('o auxiliar do computador não confirmou'), denied: [],
        }), CODEX_TURN_TIMEOUT_MS + HOST_PRESENCE_MS).unref();
      }
    } else if (r.stage === 'finished' && entry.active) {
      const denied = Array.isArray(r.denied) ? r.denied.filter((item): item is string => typeof item === 'string').slice(0, 10).map((item) => item.slice(0, 60)) : [];
      this.end(id, { ok: r.ok, error, denied });
    }
  }

  private end(id: string, result: HeadlessOutcome): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timeout);
    if (!entry.active) entry.started({ ok: false, error: result.error || tr('o auxiliar do Codex não confirmou a entrega') });
    entry.finished(result);
  }
}
