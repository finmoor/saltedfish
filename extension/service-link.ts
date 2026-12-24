import { BridgeHandshake } from './bridge-auth';
import { EXTENSION_REQUIRES_SERVER, type JsonObject, type WireCommand } from '../src/shared';
import { bridgeAddress } from '../src/service-address';

export interface LinkStatus { state: string; message: string }
export interface ServiceInfo { serviceId?: string; machine?: string; canManage: boolean; extensionRelease?: { version: string; versionName: string } }
export interface LinkCredentials { token: string; pairingId?: string; managerToken?: string }
/** 一条命令的来路：结果只回给派来它的那次连接，断线重连后不会发到新连接上。 */
export interface LinkCall { reply(frame: JsonObject): void; live(): boolean }
export interface LinkHost {
  /** 握手里报的浏览器身份。查 Chrome 账号是异步的，要在建 WebSocket 之前做完。 */
  profile(): Promise<JsonObject & { id: string; instanceId: string }>;
  command(link: ServiceLink, command: WireCommand, call: LinkCall): Promise<void>;
  connected(link: ServiceLink): Promise<void> | void;
  disconnected(link: ServiceLink): void;
}

const HANDSHAKE_MS = 8000, HEARTBEAT_MS = 20000, RETRY_MIN_MS = 1000, RETRY_MAX_MS = 30000;

/** 到一个服务的连接：握手、心跳、断线重连。一个浏览器可以同时连几个服务，每条连接各管各的，互不影响。 */
export class ServiceLink {
  status: LinkStatus = { state: 'starting', message: '' };
  service: ServiceInfo = { canManage: false };
  compatible = false;
  /** 最近一次断开的时间；还没连上过就从建这条连接算起。 */
  lostAt = Date.now();
  private socket?: WebSocket;
  private bridge?: BridgeHandshake;
  private connecting = false;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private retryMs = RETRY_MIN_MS;

  constructor(readonly address: string, readonly credentials: LinkCredentials, private host: LinkHost) {}

  get ready() { return this.status.state === 'connected'; }
  private get open() { return this.socket?.readyState === WebSocket.OPEN && !!this.bridge?.ready; }

  async connect(): Promise<void> {
    if (this.stopped || this.connecting || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) return;
    this.connecting = true;
    try {
      this.status = { state: 'connecting', message: '' };
      // 配对密钥只作 HMAC 密钥：第一帧只带随机数，服务先证明自己，核对通过后扩展才发出自己的证明和身份。
      // 身份要在建 WebSocket 之前取好：建好后到绑定事件之间不能有 await，否则连接很快时 open/close 会漏掉。
      const profile = await this.host.profile();
      if (this.stopped) return;
      const current = new WebSocket(bridgeAddress(this.address)), bridge = new BridgeHandshake(this.credentials.token, profile, undefined, this.credentials.pairingId);
      this.socket = current; this.bridge = bridge;
      this.handshake = setTimeout(() => { if (this.socket === current && this.status.state !== 'connected') current.close(); }, HANDSHAKE_MS);
      current.onopen = () => current.send(bridge.hello());
      current.onmessage = event => {
        if (this.socket !== current) return;
        void this.receive(current, bridge, String(event.data)).catch(error => { this.status = { state: 'error', message: String(error) }; });
      };
      current.onerror = () => { /* close 事件统一处理重连。 */ };
      current.onclose = () => {
        if (this.socket !== current) return;
        if (this.ready) this.lostAt = Date.now();
        this.socket = undefined; this.bridge = undefined; this.compatible = false;
        this.service = { canManage: false, ...(this.service.machine ? { machine: this.service.machine } : {}) };
        this.clearTimers();
        if (this.status.state !== 'error') this.status = { state: 'offline', message: '服务尚未连接，将自动重试。请核对地址、网络及服务器证书。' };
        this.host.disconnected(this);
        this.retry = setTimeout(() => void this.connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      };
    } finally { this.connecting = false; }
  }

  /** 不再使用这条连接：断开，也不重连。 */
  stop() {
    if (this.ready) this.lostAt = Date.now();
    this.stopped = true; this.clearTimers();
    const old = this.socket; this.socket = undefined; this.bridge = undefined; old?.close();
  }

  event(method: string, params: JsonObject, tabId?: number) { if (this.open) this.socket!.send(JSON.stringify({ type: 'event', method, params, tabId })); }

  private clearTimers() {
    if (this.retry) clearTimeout(this.retry); if (this.heartbeat) clearInterval(this.heartbeat); if (this.handshake) clearTimeout(this.handshake);
    this.retry = this.heartbeat = this.handshake = undefined;
  }

  private async receive(current: WebSocket, bridge: BridgeHandshake, raw: string) {
    const frame = JSON.parse(raw) as JsonObject;
    if (!bridge.ready) {
      // 握手阶段只处理握手帧；握手完成前不会执行任何命令。
      const step = await bridge.receive(frame);
      if (this.socket !== current) return;
      if (step.kind === 'send') current.send(step.frame);
      else if (step.kind === 'ready') await this.accepted(current, step.capabilities, frame);
      else { this.status = { state: 'error', message: step.message }; this.retryMs = RETRY_MAX_MS; current.close(); }
      return;
    }
    if (frame.type === 'rejected') { this.status = { state: 'error', message: String(frame.message) }; this.retryMs = RETRY_MAX_MS; current.close(); }
    else if (frame.type === 'command') await this.host.command(this, frame as unknown as WireCommand, {
      reply: reply => { if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify(reply)); },
      live: () => this.socket === current,
    });
  }

  private async accepted(current: WebSocket, capabilities: string[], frame: JsonObject) {
    if (this.handshake) clearTimeout(this.handshake);
    this.compatible = EXTENSION_REQUIRES_SERVER.every(item => capabilities.includes(item));
    const release = frame.extensionRelease as { version?: unknown; versionName?: unknown } | undefined;
    this.service = {
      canManage: frame.canManage === true,
      ...(typeof frame.serviceId === 'string' ? { serviceId: frame.serviceId } : {}),
      // 0.3.38 起服务报自己的机器名：连着几台电脑时，界面和报错里用它，不用让人认 IP。
      ...(typeof frame.serviceMachine === 'string' && frame.serviceMachine ? { machine: frame.serviceMachine.slice(0, 64) } : {}),
      ...(typeof release?.version === 'string' && typeof release.versionName === 'string' ? { extensionRelease: { version: release.version, versionName: release.versionName } } : {}),
    };
    this.status = this.compatible ? { state: 'connected', message: '已连接服务' } : { state: 'error', message: '服务与扩展版本不兼容：更新两者为同一版本，或刷新回滚后的扩展。' };
    this.retryMs = RETRY_MIN_MS;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => { if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: 'ping' })); }, HEARTBEAT_MS);
    await this.host.connected(this);
  }
}
