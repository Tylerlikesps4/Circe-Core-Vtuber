import { createHash, randomUUID } from "node:crypto";
import type { CirceEvent, EventBus } from "./bus.js";

/**
 * OBS WebSocket v5 bridge (opt-in; zero dependencies: Node 22's global
 * WebSocket + node:crypto). Switches program scenes from cues and from the
 * BRB / emergency controls, with one hard rule: it NEVER switches a scene
 * while she is speaking. A switch requested mid-sentence is held and applied
 * the moment speech ends (an emergency request outranks any other pending one).
 *
 * Protocol (obs-websocket 5.x): server Hello (op 0, optional auth challenge)
 * → client Identify (op 1, `base64(sha256(base64(sha256(password + salt)) +
 * challenge))`) → Identified (op 2); requests are op 6, responses op 7.
 */
export interface ObsSocket {
  addEventListener(type: string, handler: (event: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

export interface ObsOptions {
  host?: string;
  /** obs-websocket port (default 4455). */
  port?: number;
  /** obs-websocket server password, when authentication is enabled. */
  password?: string;
  /**
   * Cue → scene map. Keys are expression names from her `*markers*` (e.g.
   * "gasp") or `event:<bus type>` (e.g. "event:game", "event:duet-turn").
   */
  cueScenes?: Record<string, string>;
  /** Scene for POST /obs/brb. */
  brbScene?: string;
  /** Scene for POST /obs/emergency (e.g. a "technical difficulties" card). */
  emergencyScene?: string;
  /** Scene to return to on POST /obs/back. */
  defaultScene?: string;
  /** Minimum gap between cue-driven switches (default 5000ms); manual switches ignore it. */
  cueCooldownMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Test hook. */
  wsFactory?: (url: string) => ObsSocket;
}

export type ObsState = "disconnected" | "connecting" | "identifying" | "ready";

interface PendingSwitch {
  scene: string;
  reason: string;
  emergency: boolean;
}

/** obs-websocket v5 authentication string. */
export function obsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256").update(password + salt).digest("base64");
  return createHash("sha256").update(secret + challenge).digest("base64");
}

function defaultWs(url: string): ObsSocket {
  if (typeof WebSocket === "undefined") {
    throw new Error("global WebSocket unavailable — Node 22.4+ required for the OBS bridge");
  }
  return new WebSocket(url, "obswebsocket.json") as unknown as ObsSocket;
}

export class ObsBridge {
  private ws: ObsSocket | null = null;
  private state: ObsState = "disconnected";
  private closed = true;
  private reconnects = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lipDepth = 0;
  private streaming = false;
  private pending: PendingSwitch | null = null;
  private current: string | null = null;
  private lastCueAt = 0;
  private readonly options: Required<Omit<ObsOptions, "password" | "brbScene" | "emergencyScene" | "defaultScene">> &
    Pick<ObsOptions, "password" | "brbScene" | "emergencyScene" | "defaultScene">;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly bus: EventBus,
    options: ObsOptions = {},
  ) {
    this.options = {
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 4455,
      password: options.password,
      cueScenes: options.cueScenes ?? {},
      brbScene: options.brbScene,
      emergencyScene: options.emergencyScene,
      defaultScene: options.defaultScene,
      cueCooldownMs: Math.max(0, options.cueCooldownMs ?? 5000),
      reconnectBaseMs: options.reconnectBaseMs ?? 1000,
      reconnectMaxMs: options.reconnectMaxMs ?? 30_000,
      wsFactory: options.wsFactory ?? defaultWs,
    };
    this.unsubscribe = bus.on((event) => this.observe(event));
  }

  /** True while any speech is in flight (sentence lip-sync or a streamed reply). */
  get speaking(): boolean {
    return this.lipDepth > 0 || this.streaming;
  }

  status(): { state: ObsState; speaking: boolean; scene: string | null; pending: PendingSwitch | null } {
    return { state: this.state, speaking: this.speaking, scene: this.current, pending: this.pending };
  }

  start(): void {
    if (!this.closed) return;
    this.closed = false;
    this.reconnects = 0;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
    this.setState("disconnected");
  }

  dispose(): void {
    this.stop();
    this.unsubscribe();
  }

  /**
   * Request a program-scene switch. Applied now when idle and connected;
   * otherwise held until speech ends / OBS is ready. Returns what happened.
   */
  switchScene(scene: string, reason = "manual", emergency = false): "switched" | "deferred" {
    const request: PendingSwitch = { scene, reason, emergency };
    if (this.speaking || this.state !== "ready") {
      if (!this.pending || emergency || !this.pending.emergency) this.pending = request;
      this.bus.emit("obs-scene-deferred", {
        scene,
        reason,
        why: this.speaking ? "she is speaking" : `obs ${this.state}`,
      });
      return "deferred";
    }
    this.apply(request);
    return "switched";
  }

  brb(): "switched" | "deferred" | "unconfigured" {
    return this.options.brbScene ? this.switchScene(this.options.brbScene, "brb") : "unconfigured";
  }

  emergency(): "switched" | "deferred" | "unconfigured" {
    if (!this.options.emergencyScene) return "unconfigured";
    this.bus.emit("obs-emergency", { scene: this.options.emergencyScene });
    return this.switchScene(this.options.emergencyScene, "emergency", true);
  }

  back(): "switched" | "deferred" | "unconfigured" {
    return this.options.defaultScene ? this.switchScene(this.options.defaultScene, "back") : "unconfigured";
  }

  private observe(event: CirceEvent): void {
    switch (event.type) {
      case "lip-start":
        this.lipDepth++;
        return;
      case "lip-end":
        this.lipDepth = Math.max(0, this.lipDepth - 1);
        // let every subscriber see speech end before the held switch fires
        queueMicrotask(() => this.flushPending());
        return;
      case "stream-start":
        this.streaming = true;
        return;
      case "stream-end":
        this.streaming = false;
        queueMicrotask(() => this.flushPending());
        return;
      case "expression": {
        const scene = typeof event.expression === "string" ? this.options.cueScenes[event.expression] : undefined;
        if (scene) this.cue(scene, `cue *${String(event.marker ?? event.expression)}*`);
        return;
      }
      default: {
        if (event.type.startsWith("obs-")) return;
        const scene = this.options.cueScenes[`event:${event.type}`];
        if (scene) this.cue(scene, `event ${event.type}`);
      }
    }
  }

  private cue(scene: string, reason: string): void {
    if (scene === this.current && !this.pending) return;
    const now = Date.now();
    if (now - this.lastCueAt < this.options.cueCooldownMs) return;
    this.lastCueAt = now;
    this.switchScene(scene, reason);
  }

  private flushPending(): void {
    if (!this.pending || this.speaking || this.state !== "ready") return;
    const next = this.pending;
    this.pending = null;
    this.apply(next);
  }

  private apply(request: PendingSwitch): void {
    this.current = request.scene;
    this.request("SetCurrentProgramScene", { sceneName: request.scene });
    this.bus.emit("obs-scene", { scene: request.scene, reason: request.reason, emergency: request.emergency });
  }

  private request(requestType: string, requestData: Record<string, unknown> = {}): void {
    try {
      this.ws?.send(JSON.stringify({ op: 6, d: { requestType, requestId: randomUUID(), requestData } }));
    } catch (err) {
      this.bus.emit("obs-error", { message: (err as Error).message });
    }
  }

  private connect(): void {
    this.setState("connecting");
    let socket: ObsSocket;
    try {
      socket = this.options.wsFactory(`ws://${this.options.host}:${this.options.port}`);
    } catch (err) {
      this.bus.emit("obs-error", { message: `cannot create socket: ${(err as Error).message}` });
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    socket.addEventListener("message", (event: unknown) => this.onMessage(event));
    socket.addEventListener("close", () => {
      this.ws = null;
      this.setState("disconnected");
      if (!this.closed) this.scheduleReconnect();
    });
    socket.addEventListener("error", () => this.bus.emit("obs-error", { message: "socket error" }));
  }

  private onMessage(event: unknown): void {
    let message: { op?: number; d?: Record<string, unknown> };
    try {
      const data = (event as { data?: unknown }).data;
      if (typeof data !== "string") return;
      message = JSON.parse(data) as typeof message;
    } catch {
      return;
    }
    const d = message.d ?? {};
    if (message.op === 0) {
      this.setState("identifying");
      const auth = d.authentication as { challenge?: string; salt?: string } | undefined;
      const identify: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: 0 };
      if (auth?.challenge && auth.salt) {
        if (!this.options.password) {
          this.bus.emit("obs-error", { message: "OBS requires a password (set CIRCE_OBS_PASSWORD)" });
          this.ws?.close();
          return;
        }
        identify.authentication = obsAuth(this.options.password, auth.salt, auth.challenge);
      }
      this.ws?.send(JSON.stringify({ op: 1, d: identify }));
    } else if (message.op === 2) {
      this.reconnects = 0;
      this.setState("ready");
      this.flushPending();
    } else if (message.op === 7) {
      const status = d.requestStatus as { result?: boolean; comment?: string; code?: number } | undefined;
      if (status && status.result === false) {
        this.bus.emit("obs-error", {
          message: `${String(d.requestType)} failed: ${status.comment ?? `code ${status.code ?? "?"}`}`,
        });
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = Math.min(this.options.reconnectBaseMs * 2 ** this.reconnects, this.options.reconnectMaxMs);
    this.reconnects++;
    this.bus.emit("obs", { state: this.state, detail: `reconnecting in ${delay}ms` });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private setState(state: ObsState): void {
    if (this.state === state) return;
    this.state = state;
    this.bus.emit("obs", { state });
  }
}
