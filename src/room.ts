import Peer, { type DataConnection } from 'peerjs';
import { sanitizeRoomCode, type PeerProfile, type RoomConnectionState, type RoomPacket } from './core';

const ROOM_PREFIX = 'glt-v4-room-';
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

export interface RoomCallbacks {
  onStateChange: (state: RoomConnectionState, role: 'host' | 'guest' | null, detail?: string) => void;
  onPeerProfile: (profile: PeerProfile | null) => void;
  onPacket: (packet: RoomPacket) => void;
}

export type PeerFactory = (id?: string) => Pick<Peer, 'on' | 'connect' | 'reconnect' | 'destroy'>;
const defaultPeerFactory: PeerFactory = (id) =>
  id ? new Peer(id, { config: { iceServers: ICE_SERVERS } }) : new Peer({ config: { iceServers: ICE_SERVERS } });

export class BilingualPeerRoom {
  private peer: ReturnType<PeerFactory> | null = null;
  private conn: DataConnection | null = null;
  private role: 'host' | 'guest' | null = null;
  private roomCode = '';
  private sessionGen = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private localProfile: PeerProfile,
    private readonly cb: RoomCallbacks,
    private readonly createPeer: PeerFactory = defaultPeerFactory,
  ) {}

  get currentRoomCode(): string { return this.roomCode; }
  get isPeerConnected(): boolean { return Boolean(this.conn?.open); }

  updateLocalProfile(profile: PeerProfile): void {
    this.localProfile = profile;
    this.send({ type: 'profile-update', profile });
  }

  send(packet: RoomPacket): void { if (this.conn?.open) this.conn.send(packet); }

  join(rawRoomCode: string): void {
    const code = sanitizeRoomCode(rawRoomCode);
    if (code.length < 2) { this.cb.onStateChange('error', null, '请输入有效的房间号（2-24位字母或数字）'); return; }
    this.leave(false);
    this.roomCode = code;
    const gen = ++this.sessionGen;
    this.cb.onStateChange('connecting', null, `正在连接房间 ${code}...`);
    this.spawnPeer(code, 'host', gen);
  }

  private spawnPeer(code: string, targetRole: 'host' | 'guest', gen: number): void {
    const hostId = `${ROOM_PREFIX}${code}-host`;
    const peer = (this.peer = this.createPeer(targetRole === 'host' ? hostId : undefined));
    let openedAsHost = false;

    peer.on('open', () => {
      if (gen !== this.sessionGen) return;
      this.role = targetRole;
      if (targetRole === 'host') {
        openedAsHost = true;
        this.cb.onStateChange('waiting-peer', 'host', '房间已就绪，等待对方加入');
      } else {
        this.cb.onStateChange('connecting', 'guest', '已找到房主，正在建立 1v1 加密直连...');
        this.attachConn(peer.connect(hostId, { reliable: true }), gen);
      }
    });

    peer.on('connection', (inc) => {
      if (gen !== this.sessionGen) return;
      if (this.conn?.open) { inc.close(); return; }
      this.attachConn(inc, gen);
    });

    peer.on('disconnected', () => { if (gen === this.sessionGen) try { peer.reconnect(); } catch { /* noop */ } });

    peer.on('error', (err: Error & { type?: string }) => {
      if (gen !== this.sessionGen) return;
      if (targetRole === 'host' && !openedAsHost && err.type === 'unavailable-id') {
        peer.destroy(); this.spawnPeer(code, 'guest', gen); return;
      }
      if (targetRole === 'guest' && err.type === 'peer-unavailable') {
        peer.destroy(); this.spawnPeer(code, 'host', gen); return;
      }
      this.cb.onStateChange('error', this.role, err.message || '房间连接异常');
    });
  }

  private attachConn(conn: DataConnection, gen: number): void {
    this.conn = conn;
    let wasOpened = false;
    conn.on('open', () => {
      if (gen !== this.sessionGen || this.conn !== conn) return;
      wasOpened = true;
      this.cb.onStateChange('connected', this.role, '双人 1v1 已直连');
      this.send({ type: 'hello', profile: this.localProfile });
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.send({ type: 'ping', ts: Date.now() }), 10000);
    });

    conn.on('data', (raw) => {
      if (gen !== this.sessionGen || this.conn !== conn) return;
      const pkt = raw as RoomPacket;
      if (!pkt || typeof pkt !== 'object' || !('type' in pkt)) return;
      if (pkt.type === 'hello' || pkt.type === 'profile-update') this.cb.onPeerProfile(pkt.profile);
      else if (pkt.type !== 'ping') this.cb.onPacket(pkt);
    });

    const onDrop = () => {
      if (this.conn !== conn) return;
      if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
      this.conn = null;
      this.cb.onPeerProfile(null);
      if (gen === this.sessionGen) {
        if (this.role === 'host') this.cb.onStateChange('waiting-peer', 'host', '对方已离开，等待重新加入');
        else if (!wasOpened) this.cb.onStateChange('error', 'guest', '该房间已有两人通话中（仅限 1 对 1）');
        else if (this.roomCode) { this.peer?.destroy(); this.spawnPeer(this.roomCode, 'host', gen); }
      }
    };
    conn.on('close', onDrop);
    conn.on('error', onDrop);
  }

  leave(emitIdle = true): void {
    this.sessionGen++;
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    try { this.conn?.close(); } catch { /* noop */ }
    try { this.peer?.destroy(); } catch { /* noop */ }
    this.conn = this.peer = this.role = null;
    this.roomCode = '';
    this.cb.onPeerProfile(null);
    if (emitIdle) this.cb.onStateChange('idle', null);
  }
}

export { sanitizeRoomCode };
