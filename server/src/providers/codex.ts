import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../env.js';

/** Official app-server JSONL transport. Credentials belong to this app only. */
export class CodexClient {
  constructor(readonly home = env.codexHome) {}
  private child?: ChildProcessWithoutNullStreams;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private listeners = new Set<(method: string, params: any) => void>();
  private ready?: Promise<void>;
  private modelCatalog?: { expiresAt: number; request: Promise<any> };
  private send(value: unknown) { this.child?.stdin.write(JSON.stringify(value) + '\n'); }
  async start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const cwd = path.join(this.home, 'empty');
      fs.mkdirSync(cwd, { recursive: true });
      const flags = ['shell_tool', 'apps', 'multi_agent', 'hooks', 'remote_plugin', 'shell_snapshot', 'view_image'];
      // No shell, plugins, connectors or inherited credentials on the model process.
      const args = flags.flatMap(k => ['-c', `features.${k}=false`]);
      // The bundled Codex launcher uses env to find Node, including under launchd's minimal PATH.
      const binPath = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
      const child = this.child = spawn(env.codexBin, [...args, '-c', 'web_search="disabled"', '-c', 'cli_auth_credentials_store="file"', 'app-server'], {
        cwd, stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: binPath, HOME: this.home, CODEX_HOME: this.home, TMPDIR: process.env.TMPDIR, RUST_LOG: 'error' },
      });
      const fail = () => {
        if (this.child !== child) return;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Codex disconnected. Reconnect in Settings.')); }
        this.pending.clear(); this.ready = undefined; this.child = undefined; this.modelCatalog = undefined;
        for (const fn of this.listeners) fn('transport/closed', {});
      };
      this.child.once('error', fail); this.child.once('exit', fail);
      this.child.stderr.on('data', () => { /* Never print authentication or tool data. */ });
      readline.createInterface({ input: this.child.stdout }).on('line', line => {
        let m: any; try { m = JSON.parse(line); } catch { return; }
        if (m.id !== undefined && !m.method) {
          const p = this.pending.get(m.id); if (!p) return;
          clearTimeout(p.timer); this.pending.delete(m.id);
          m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
        } else if (m.method && m.id !== undefined) {
          // This adapter only plans. Native actions can never bypass our approval journal.
          const result = m.method.includes('requestApproval') ? { decision: 'decline' } : undefined;
          this.send(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: 'Use the assistant tool interface.' } });
        } else if (m.method) for (const fn of this.listeners) fn(m.method, m.params);
      });
      try { await this.request('initialize', { clientInfo: { name: 'personal_assistant', version: '0.1.0', title: 'Personal Assistant' } }); } catch (error) { this.child?.kill(); this.ready = undefined; throw error; }
      this.send({ method: 'initialized', params: {} });
    })();
    return this.ready;
  }
  request(method: string, params: unknown = {}, timeout = 20000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} timed out.`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params });
    });
  }
  on(fn: (method: string, params: any) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  listModels(refresh = false) {
    if (!refresh && this.modelCatalog && Date.now() < this.modelCatalog.expiresAt) return this.modelCatalog.request;
    const request = this.fetchModels().catch((error) => {
      if (this.modelCatalog?.request === request) this.modelCatalog = undefined;
      throw error;
    });
    this.modelCatalog = { expiresAt: Date.now() + 5 * 60_000, request };
    return request;
  }
  private async fetchModels() {
    const models = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    const deadline = Date.now() + 10_000;
    do {
      const result = await this.request('model/list', { cursor }, Math.max(1, deadline - Date.now()));
      if (!Array.isArray(result?.data)) throw new Error('Codex did not return a model list.');
      models.push(...result.data);
      cursor = result.nextCursor || undefined;
      if (cursor && (seen.has(cursor) || Date.now() >= deadline)) throw new Error('Codex could not finish listing models.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return models;
  }
  async status() {
    await this.start();
    const account = await this.request('account/read', { refreshToken: false });
    if (account.account?.type === 'apiKey') return { account: null, error: 'API-key login is disabled. Sign in with ChatGPT.' };
    const [models, limits] = await Promise.allSettled([
      account.account ? this.listModels(true) : Promise.resolve([]),
      account.account ? this.request('account/rateLimits/read', {}) : Promise.resolve(null),
    ]);
    return { ...account, models: models.status === 'fulfilled' ? models.value : [], limits: limits.status === 'fulfilled' ? limits.value : null };
  }
  async login() { await this.start(); return this.request('account/login/start', { type: 'chatgptDeviceCode' }, 30000); }
  async cancelLogin(loginId: string) { await this.start(); return this.request('account/login/cancel', { loginId }); }
  close() {
    const child=this.child;this.child=undefined;this.ready=undefined;
    this.modelCatalog = undefined;
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Codex disconnected. Reconnect in Settings.'));}
    this.pending.clear();
    for(const fn of this.listeners)fn('transport/closed',{});
    child?.kill();
  }
}
export const codex = new CodexClient();
