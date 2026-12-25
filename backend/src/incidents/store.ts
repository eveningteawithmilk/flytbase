import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CreateIncidentResponse,
  IncidentEvent,
  IncidentEventType,
  IncidentInfo,
  IncidentParticipant,
  IncidentStatus,
  ParticipantStatus,
} from '@cockpit/protocol';

const MAX_NAME_LEN = 60;
const MAX_CLIENT_KEY_LEN = 128;

function randomSecret(): string {
  return randomBytes(24).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface ParticipantRecord {
  id: string;
  name: string;
  token: string;
  status: ParticipantStatus;
  everConnected: boolean;
  joinedAt: number;
  lastSeenAt: number;
  sockets: Set<string>;
}

interface IncidentRecord {
  shareToken: string;
  ownerToken: string;
  status: IncidentStatus;
  createdAt: number;
  endedAt: number | null;
  nextSeq: number;
  participants: Map<string, ParticipantRecord>;
  clientKeys: Map<string, string>;
  events: IncidentEvent[];
}

export type IncidentError = 'not_found' | 'ended' | 'unauthorized' | 'invalid_name' | 'left';

export type IncidentResult<T> = { ok: true } & T | { ok: false; reason: IncidentError };

export class IncidentStore {
  private incidents = new Map<string, IncidentRecord>();

  create(now = Date.now()): CreateIncidentResponse {
    const shareToken = randomSecret();
    const ownerToken = randomSecret();
    const record: IncidentRecord = {
      shareToken,
      ownerToken,
      status: 'active',
      createdAt: now,
      endedAt: null,
      nextSeq: 1,
      participants: new Map(),
      clientKeys: new Map(),
      events: [],
    };
    this.appendEvent(record, 'created', now);
    this.incidents.set(shareToken, record);
    return { shareToken, ownerToken, incident: this.snapshot(record) };
  }

  get(shareToken: string): IncidentResult<{ incident: IncidentInfo }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };
    return { ok: true, incident: this.snapshot(record) };
  }

  isActive(shareToken: string): boolean {
    const record = this.incidents.get(shareToken);
    return !!record && record.status === 'active';
  }

  join(
    shareToken: string,
    input: { name: unknown; clientKey?: unknown },
    now = Date.now(),
  ): IncidentResult<{ participantId: string; participantToken: string; incident: IncidentInfo; created: boolean }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    const clientKey =
      typeof input.clientKey === 'string' && input.clientKey.trim().length > 0 && input.clientKey.length <= MAX_CLIENT_KEY_LEN
        ? input.clientKey.trim()
        : undefined;

    if (clientKey) {
      const existingId = record.clientKeys.get(clientKey);
      if (existingId) {
        const existing = record.participants.get(existingId);
        if (existing) {
          if (existing.status === 'left') {
            existing.status = 'offline';
            existing.everConnected = false;
            existing.lastSeenAt = now;
            if (typeof input.name === 'string') {
              const trimmed = input.name.trim();
              if (trimmed.length > 0 && trimmed.length <= MAX_NAME_LEN) existing.name = trimmed;
            }
            this.appendEvent(record, 'joined', now, existing);
            return {
              ok: true,
              participantId: existing.id,
              participantToken: existing.token,
              incident: this.snapshot(record),
              created: true,
            };
          }
          return {
            ok: true,
            participantId: existing.id,
            participantToken: existing.token,
            incident: this.snapshot(record),
            created: false,
          };
        }
      }
    }

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > MAX_NAME_LEN) {
      return { ok: false, reason: 'invalid_name' };
    }

    const participant: ParticipantRecord = {
      id: randomUUID(),
      name,
      token: randomSecret(),
      status: 'offline',
      everConnected: false,
      joinedAt: now,
      lastSeenAt: now,
      sockets: new Set(),
    };
    record.participants.set(participant.id, participant);
    if (clientKey) record.clientKeys.set(clientKey, participant.id);
    this.appendEvent(record, 'joined', now, participant);

    return {
      ok: true,
      participantId: participant.id,
      participantToken: participant.token,
      incident: this.snapshot(record),
      created: true,
    };
  }

  onSocketConnect(
    shareToken: string,
    participantToken: string,
    socketId: string,
    now = Date.now(),
  ): IncidentResult<{ participantId: string; incident: IncidentInfo; changed: boolean }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    const participant = this.findParticipantByToken(record, participantToken);
    if (!participant) return { ok: false, reason: 'unauthorized' };
    if (participant.status === 'left') return { ok: false, reason: 'left' };

    const wasEmpty = participant.sockets.size === 0;
    participant.sockets.add(socketId);
    let changed = false;

    if (wasEmpty) {
      const wasConnected = participant.everConnected;
      participant.everConnected = true;
      participant.status = 'connected';
      participant.lastSeenAt = now;
      changed = true;
      if (wasConnected) {
        this.appendEvent(record, 'reconnected', now, participant);
      }
    }

    return { ok: true, participantId: participant.id, incident: this.snapshot(record), changed };
  }

  onSocketDisconnect(
    shareToken: string,
    participantId: string,
    socketId: string,
    now = Date.now(),
  ): IncidentInfo | null {
    const record = this.incidents.get(shareToken);
    if (!record || record.status === 'ended') return null;

    const participant = record.participants.get(participantId);
    if (!participant) return null;

    participant.sockets.delete(socketId);
    if (participant.status === 'left') return null;

    if (participant.sockets.size === 0 && participant.status === 'connected') {
      participant.status = 'offline';
      participant.lastSeenAt = now;
      this.appendEvent(record, 'disconnected', now, participant);
      return this.snapshot(record);
    }

    return null;
  }

  leave(
    shareToken: string,
    participantToken: string,
    now = Date.now(),
  ): IncidentResult<{ participantId: string; socketIds: string[]; incident: IncidentInfo; changed: boolean }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    const participant = this.findParticipantByToken(record, participantToken);
    if (!participant) return { ok: false, reason: 'unauthorized' };

    if (participant.status === 'left') {
      return {
        ok: true,
        participantId: participant.id,
        socketIds: [],
        incident: this.snapshot(record),
        changed: false,
      };
    }

    const socketIds = Array.from(participant.sockets);
    participant.sockets.clear();
    participant.status = 'left';
    participant.lastSeenAt = now;
    this.appendEvent(record, 'left', now, participant);

    return {
      ok: true,
      participantId: participant.id,
      socketIds,
      incident: this.snapshot(record),
      changed: true,
    };
  }

  end(
    shareToken: string,
    ownerToken: string,
    now = Date.now(),
  ): IncidentResult<{ incident: IncidentInfo }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (!ownerToken || !safeEqual(record.ownerToken, ownerToken)) {
      return { ok: false, reason: 'unauthorized' };
    }
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    record.status = 'ended';
    record.endedAt = now;
    for (const participant of record.participants.values()) {
      participant.sockets.clear();
      if (participant.status === 'connected') {
        participant.status = 'offline';
        participant.lastSeenAt = now;
      }
    }
    this.appendEvent(record, 'ended', now);

    return { ok: true, incident: this.snapshot(record) };
  }

  private findParticipantByToken(record: IncidentRecord, token: string): ParticipantRecord | undefined {
    if (!token) return undefined;
    for (const participant of record.participants.values()) {
      if (safeEqual(participant.token, token)) return participant;
    }
    return undefined;
  }

  private appendEvent(
    record: IncidentRecord,
    type: IncidentEventType,
    timestamp: number,
    participant?: ParticipantRecord,
  ): void {
    const event: IncidentEvent = {
      seq: record.nextSeq++,
      type,
      timestamp,
      ...(participant ? { participantId: participant.id, participantName: participant.name } : {}),
    };
    record.events.push(event);
  }

  private snapshot(record: IncidentRecord): IncidentInfo {
    const participants: IncidentParticipant[] = Array.from(record.participants.values()).map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      joinedAt: p.joinedAt,
      lastSeenAt: p.lastSeenAt,
    }));
    return {
      shareToken: record.shareToken,
      status: record.status,
      createdAt: record.createdAt,
      endedAt: record.endedAt,
      participants,
      events: record.events.map((e) => ({ ...e })),
    };
  }
}
