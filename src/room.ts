import Peer, { type DataConnection } from 'peerjs';
import type { PeerProfile, RoomConnectionState, RoomPacket } from './types';

const ROOM_PREFIX = 'glt-v4-room-';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

export function sanitizeRoomCode(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
}

export interface RoomCallbacks {
  onStateChange: (state: RoomConnectionState, role: 'host' | 'guest' | null, detail?: string) => void;
  onPeerProfile: (profile: PeerProfile | null) => void;
  onPacket: (packet: RoomPacket) => void;
}

export class BilingualPeerRoom {
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private role: 'host' | 'guest' | null = null;
  private roomCode = '';
  private localProfile: PeerProfile;
  private callbacks: RoomCallbacks;
  private heartbeatTimer: number | null = null;
  private destroyed = true;

  constructor(initialProfile: PeerProfile, callbacks: RoomCallbacks) {
    this.localProfile = initialProfile;
    this.callbacks = callbacks;
  }

  get currentRoomCode(): string {
    return this.roomCode;
  }

  get isPeerConnected(): boolean {
    return Boolean(this.conn && this.conn.open);
  }

  updateLocalProfile(profile: PeerProfile): void {
    this.localProfile = profile;
    this.send({ type: 'profile-update', profile });
  }

  send(packet: RoomPacket): void {
    if (this.conn && this.conn.open) {
      this.conn.send(packet);
    }
  }

  join(rawRoomCode: string): void {
    const code = sanitizeRoomCode(rawRoomCode);
    if (!code) {
      this.callbacks.onStateChange('error', null, '请输入有效的房间号（字母或数字）');
      return;
    }

    this.leave(false);
    this.destroyed = false;
    this.roomCode = code;
    this.callbacks.onStateChange('connecting', null, `正在连接房间 ${code}...`);

    this.tryAsHost(code);
  }

  private tryAsHost(code: string): void {
    const hostPeerId = `${ROOM_PREFIX}${code}-host`;
    const peer = new Peer(hostPeerId, {
      config: { iceServers: ICE_SERVERS },
    });
    this.peer = peer;

    let openedAsHost = false;

    peer.on('open', () => {
      if (this.destroyed || this.peer !== peer) return;
      openedAsHost = true;
      this.role = 'host';
      this.callbacks.onStateChange('waiting-peer', 'host', '房间已就绪，等待对方加入');
    });

    peer.on('connection', (incoming) => {
      if (this.destroyed || this.peer !== peer) return;
      // Enforce strict 1-on-1 room: replace stale closed connection, reject 3rd party if active
      if (this.conn && this.conn.open) {
        incoming.close();
        return;
      }
      this.attachConnection(incoming);
    });

    peer.on('disconnected', () => {
      if (this.destroyed || this.peer !== peer) return;
      try {
        peer.reconnect();
      } catch {
        // Ignore reconnect error
      }
    });

    peer.on('error', (err: Error & { type?: string }) => {
      if (this.destroyed || this.peer !== peer) return;

      if (!openedAsHost && err.type === 'unavailable-id') {
        // Host already exists in this room -> automatically join as Guest!
        peer.destroy();
        this.connectAsGuest(code, hostPeerId);
        return;
      }

      this.callbacks.onStateChange('error', this.role, err.message || '房间信令连接异常');
    });
  }

  private connectAsGuest(code: string, hostPeerId: string): void {
    const peer = new Peer({
      config: { iceServers: ICE_SERVERS },
    });
    this.peer = peer;
    this.role = 'guest';

    peer.on('open', () => {
      if (this.destroyed || this.peer !== peer) return;
      this.callbacks.onStateChange('connecting', 'guest', `已找到房主，正在建立 1v1 加密直连...`);
      const outgoing = peer.connect(hostPeerId, { reliable: true });
      this.attachConnection(outgoing);
    });

    peer.on('disconnected', () => {
      if (this.destroyed || this.peer !== peer) return;
      try {
        peer.reconnect();
      } catch {
        // Ignore reconnect error
      }
    });

    peer.on('error', (err: Error & { type?: string }) => {
      if (this.destroyed || this.peer !== peer) return;
      if (err.type === 'peer-unavailable') {
        // Host just left; promote self to Host seamlessly
        peer.destroy();
        this.tryAsHost(code);
        return;
      }
      this.callbacks.onStateChange('error', 'guest', err.message || '无法连接到对方房间');
    });
  }

  private attachConnection(conn: DataConnection): void {
    this.conn = conn;

    conn.on('open', () => {
      if (this.destroyed || this.conn !== conn) return;
      this.callbacks.onStateChange('connected', this.role, '双人 1v1 已直连');
      this.send({ type: 'hello', profile: this.localProfile });
      this.startHeartbeat();
    });

    conn.on('data', (raw) => {
      if (this.destroyed || this.conn !== conn) return;
      const packet = raw as RoomPacket;
      if (!packet || typeof packet !== 'object' || !('type' in packet)) return;

      if (packet.type === 'hello' || packet.type === 'profile-update') {
        this.callbacks.onPeerProfile(packet.profile);
        return;
      }
      if (packet.type === 'ping') {
        return;
      }
      this.callbacks.onPacket(packet);
    });

    conn.on('close', () => {
      if (this.conn !== conn) return;
      this.stopHeartbeat();
      this.conn = null;
      this.callbacks.onPeerProfile(null);

      if (!this.destroyed) {
        if (this.role === 'host') {
          this.callbacks.onStateChange('waiting-peer', 'host', '对方已离开，等待重新加入');
        } else if (this.roomCode) {
          // Guest promotes or reconnects if host refreshed
          this.tryAsHost(this.roomCode);
        }
      }
    });

    conn.on('error', () => {
      if (this.conn !== conn) return;
      this.callbacks.onPeerProfile(null);
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ type: 'ping', ts: Date.now() });
    }, 10000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  leave(emitIdle = true): void {
    this.destroyed = true;
    this.stopHeartbeat();
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
    this.role = null;
    this.roomCode = '';
    this.callbacks.onPeerProfile(null);
    if (emitIdle) {
      this.callbacks.onStateChange('idle', null);
    }
  }
}
