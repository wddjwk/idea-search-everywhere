import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import type {
  Config,
  FileRow,
  IndexStatus,
  InitializeParams,
  RpcNotification,
  RpcResponse,
  SearchFilesResult,
  SearchSymbolsResult,
  SymbolRow,
  TextRow,
  TextSearchChunk,
  TextSearchDone,
  TextSearchResult,
  Family,
} from "./types";

type Listener = (params: unknown) => void;

/** The sidecar: one `ise-server` process speaking newline-delimited JSON over stdio. */
export class Server {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private buffer = "";
  private closed = false;
  /** Resolves when the process of the current `start()` goes away. */
  private exit = new Promise<void>(() => {});

  constructor(
    private readonly extensionPath: string,
    private readonly output: { appendLine(line: string): void },
  ) {}

  /** Resolves when the sidecar process exits; a search racing it must not wait forever. */
  get exited(): Promise<void> {
    return this.exit;
  }

  /** The directory under `bin/` this platform's sidecar is packaged in. */
  static platformDir(): string {
    const platform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
    return `${platform}-${process.arch}`;
  }

  /** Where the packaged binary lives; `ISE_SERVER_BIN` overrides it for development. */
  static binaryPath(extensionPath: string): string {
    const override = process.env.ISE_SERVER_BIN;
    if (override) return override;
    const name = process.platform === "win32" ? "ise-server.exe" : "ise-server";
    const packaged = join(extensionPath, "bin", Server.platformDir(), name);
    if (existsSync(packaged)) return packaged;
    // Running from the sources: fall back to the debug build.
    const local = join(extensionPath, "core", "target", "debug", name);
    if (existsSync(local)) return local;
    const release = join(extensionPath, "core", "target", "release", name);
    if (existsSync(release)) return release;
    return packaged;
  }

  start(): void {
    this.closed = false;
    const bin = Server.binaryPath(this.extensionPath);
    this.output.appendLine(`starting ${bin}`);
    // A VSIX carries no executable bit: the file arrives with mode 0644 and the
    // spawn would fail with EACCES.
    if (process.platform !== "win32") {
      try {
        chmodSync(bin, 0o755);
      } catch {
        // A read-only extension folder keeps the mode it came with.
      }
    }
    const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    let gone: () => void = () => {};
    this.exit = new Promise<void>((resolve) => (gone = resolve));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consume(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) this.output.appendLine(line);
    });
    // Without a listener a failed spawn throws out of the event loop and takes
    // the activation down with it.
    child.on("error", (error: Error) => {
      this.output.appendLine(`spawn failed: ${error.message}`);
      if (this.child !== child) return;
      this.fail(new Error(`ise-server could not start: ${error.message}`));
      gone();
    });
    child.on("exit", (code, signal) => {
      this.output.appendLine(`exited (code ${code}, signal ${signal})`);
      // A process stopped for a restart must not answer for the one that replaced it.
      if (this.child !== child) return;
      this.fail(new Error(`ise-server exited (code ${code})`));
      gone();
    });
  }

  /** Rejects everything still waiting and forgets the process. */
  private fail(error: Error): void {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.child = undefined;
  }

  /** Kills the process; a later `start()` brings a fresh one up. */
  stop(): void {
    this.child?.stdin.end();
    this.child?.kill();
    this.child = undefined;
  }

  /** Stops for good: later requests fail instead of waiting for a restart. */
  dispose(): void {
    this.closed = true;
    this.stop();
  }

  get running(): boolean {
    return this.child !== undefined;
  }

  /** Subscribes to a server notification; call the result to unsubscribe. */
  on(method: string, listener: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let message: RpcResponse | RpcNotification;
      try {
        message = JSON.parse(line);
      } catch {
        this.output.appendLine(`unparsable message: ${line.slice(0, 200)}`);
        continue;
      }
      if ("id" in message) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } else {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
      }
    }
  }

  private request<T>(method: string, params?: unknown): Promise<T> {
    if (this.closed || !this.child) return Promise.reject(new Error("ise-server is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.child!.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  initialize(params: InitializeParams): Promise<{ version: string }> {
    return this.request("initialize", params);
  }

  setConfig(config: Config): Promise<{ changed: boolean }> {
    return this.request("setConfig", config);
  }

  status(): Promise<IndexStatus> {
    return this.request("status");
  }

  rebuildIndex(): Promise<void> {
    return this.request("rebuildIndex");
  }

  searchFiles(query: string, limit: number, includeIgnored: boolean): Promise<SearchFilesResult> {
    return this.request("searchFiles", { query, limit, includeIgnored });
  }

  searchDirs(query: string, limit: number, includeIgnored: boolean): Promise<SearchFilesResult> {
    return this.request("searchDirs", { query, limit, includeIgnored });
  }

  recentFiles(limit: number, includeIgnored: boolean): Promise<{ items: FileRow[] }> {
    return this.request("recentFiles", { limit, includeIgnored });
  }

  searchSymbols(query: string, family: Family, limit: number, includeIgnored: boolean): Promise<SearchSymbolsResult> {
    return this.request("searchSymbols", { query, family, limit, includeIgnored });
  }

  textSearch(requestId: string, query: string, limit: number, includeIgnored: boolean): Promise<TextSearchResult> {
    return this.request("textSearch", { requestId, query, limit, includeIgnored });
  }

  cancelTextSearch(requestId: string): Promise<void> {
    return this.request("cancelTextSearch", { requestId });
  }

  onTextChunk(listener: (chunk: TextSearchChunk) => void): () => void {
    return this.on("textSearchChunk", (params) => listener(params as TextSearchChunk));
  }

  onTextSearchDone(listener: (done: TextSearchDone) => void): () => void {
    return this.on("textSearchDone", (params) => listener(params as TextSearchDone));
  }

  onIndexState(listener: (status: IndexStatus) => void): () => void {
    return this.on("indexState", (params) => listener(params as IndexStatus));
  }

  filesChanged(changed: string[], removed: string[]): void {
    void this.request("filesChanged", { changed, removed }).catch(() => undefined);
  }

  ignoreRulesChanged(dirs: string[]): void {
    void this.request("ignoreRulesChanged", { dirs }).catch(() => undefined);
  }

  markRecent(path: string): void {
    void this.request("markRecent", { path }).catch(() => undefined);
  }
}

export type { SymbolRow, TextRow };
