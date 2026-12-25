import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { LOCATION_THRESHOLDS, movedMeaningfully } from '@cockpit/protocol';
import type {
  CreateIncidentResponse,
  IncidentEvent,
  IncidentEventType,
  IncidentInfo,
  IncidentLocationEventData,
  IncidentParticipant,
  IncidentStatus,
  LocationStatus,
  LocationUnavailablePayload,
  LocationUpdatePayload,
  ParticipantLocation,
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

interface SocketLocationState {
  status: 'available' | 'unavailable';
  reason?: 'denied' | 'error' | 'unsupported';
}

interface ParticipantRecord {
  id: string;
  name: string;
  token: string;
  status: ParticipantStatus;
  everConnected: boolean;
  joinedAt: number;
  lastSeenAt: number;
  locationStatus: LocationStatus;
  locationUnavailableReason?: 'denied' | 'error' | 'unsupported';
  location: ParticipantLocation | null;
  lastLoggedLocation: IncidentLocationEventData | null;
  sockets: Set<string>;
  socketLocationStates: Map<string, SocketLocationState>;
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

export type IncidentError = 'not_found' | 'ended' | 'unauthorized' | 'invalid_name' | 'left' | 'invalid_location';

export type IncidentResult<T> = { ok: true } & T | { ok: false; reason: IncidentError };

export class IncidentStore {
  private incidents = new Map<string, IncidentRecord>();
  private simulatorConnected = false;

  setSimulatorConnected(connected: boolean, now = Date.now()): Array<{ shareToken: string; incident: IncidentInfo }> {
    if (this.simulatorConnected === connected) return [];
    this.simulatorConnected = connected;
    return this.recordSystemEvent(
      'simulator_status',
      { reason: connected ? 'connected' : 'disconnected' },
      now,
    );
  }

  recordSystemEvent(
    type: IncidentEventType,
    extra: { deviceId?: string; message?: string; location?: IncidentLocationEventData; reason?: string },
    now = Date.now(),
  ): Array<{ shareToken: string; incident: IncidentInfo }> {
    const updated: Array<{ shareToken: string; incident: IncidentInfo }> = [];
    for (const record of this.incidents.values()) {
      if (record.status !== 'active') continue;
      this.appendEvent(record, type, now, undefined, extra);
      updated.push({ shareToken: record.shareToken, incident: this.snapshot(record, now) });
    }
    return updated;
  }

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

    const uniqueName = this.allocateDisplayName(record, name);

    const participant: ParticipantRecord = {
      id: randomUUID(),
      name: uniqueName,
      token: randomSecret(),
      status: 'offline',
      everConnected: false,
      joinedAt: now,
      lastSeenAt: now,
      locationStatus: 'unknown',
      location: null,
      lastLoggedLocation: null,
      sockets: new Set(),
      socketLocationStates: new Map(),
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
    participant.socketLocationStates.delete(socketId);
    if (participant.status === 'left') return null;

    let changed = false;

    // If the sending tab closed and only a denied/unavailable tab remains,
    // keep participant.location (so its age keeps growing) and flip locationStatus to unavailable.
    const locChanged = this.recomputeLocationStatus(record, participant, now);
    if (locChanged) changed = true;

    if (participant.sockets.size === 0 && participant.status === 'connected') {
      participant.status = 'offline';
      participant.lastSeenAt = now;
      this.appendEvent(record, 'disconnected', now, participant);
      changed = true;
    }

    return changed ? this.snapshot(record, now) : null;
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
    participant.socketLocationStates.clear();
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
      participant.socketLocationStates.clear();
      if (participant.status === 'connected') {
        participant.status = 'offline';
        participant.lastSeenAt = now;
      }
    }
    this.appendEvent(record, 'ended', now);

    return { ok: true, incident: this.snapshot(record) };
  }

  updateLocation(
    shareToken: string,
    participantId: string,
    payload: Partial<LocationUpdatePayload> | null | undefined,
    now = Date.now(),
    socketId?: string,
  ): IncidentResult<{ incident: IncidentInfo; changed: boolean }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    const participant = record.participants.get(participantId);
    if (!participant) return { ok: false, reason: 'unauthorized' };
    if (participant.status === 'left') return { ok: false, reason: 'left' };

    if (
      !payload ||
      typeof payload.latitude !== 'number' ||
      !Number.isFinite(payload.latitude) ||
      payload.latitude < -90 ||
      payload.latitude > 90 ||
      typeof payload.longitude !== 'number' ||
      !Number.isFinite(payload.longitude) ||
      payload.longitude < -180 ||
      payload.longitude > 180
    ) {
      return { ok: false, reason: 'invalid_location' };
    }

    if (socketId) {
      participant.socketLocationStates.set(socketId, { status: 'available' });
    }

    const clientTimestamp =
      typeof payload.clientTimestamp === 'number' && Number.isFinite(payload.clientTimestamp)
        ? payload.clientTimestamp
        : now;
    const rawAgeMs =
      typeof payload.readingAgeMs === 'number' && Number.isFinite(payload.readingAgeMs) ? payload.readingAgeMs : 0;
    const clampedAgeMs = Math.min(LOCATION_THRESHOLDS.MAX_READING_AGE_MS, Math.max(0, rawAgeMs));
    const accuracy =
      typeof payload.accuracy === 'number' && Number.isFinite(payload.accuracy) && payload.accuracy >= 0
        ? payload.accuracy
        : undefined;

    // Re-sending the same or older GPS reading must NEVER reset its age.
    if (participant.location && clientTimestamp <= participant.location.clientTimestamp) {
      const recovered = this.recomputeLocationStatus(record, participant, now);
      return { ok: true, incident: this.snapshot(record, now), changed: recovered };
    }

    const readingServerTime = now - clampedAgeMs;
    const nextLocation: ParticipantLocation = {
      latitude: payload.latitude,
      longitude: payload.longitude,
      ...(accuracy !== undefined ? { accuracy } : {}),
      clientTimestamp,
      readingServerTime,
      receivedAt: now,
    };

    const eventLoc: IncidentLocationEventData = {
      latitude: payload.latitude,
      longitude: payload.longitude,
      ...(accuracy !== undefined ? { accuracy } : {}),
    };

    const shouldLog =
      participant.lastLoggedLocation === null ||
      participant.locationStatus === 'unavailable' ||
      movedMeaningfully(participant.lastLoggedLocation, eventLoc);

    participant.location = nextLocation;
    participant.locationStatus = 'available';
    participant.locationUnavailableReason = undefined;
    participant.lastSeenAt = now;

    if (shouldLog) {
      participant.lastLoggedLocation = eventLoc;
      this.appendEvent(record, 'location_updated', now, participant, { location: eventLoc });
    }

    return { ok: true, incident: this.snapshot(record, now), changed: true };
  }

  markLocationUnavailable(
    shareToken: string,
    participantId: string,
    payload: Partial<LocationUnavailablePayload> | null | undefined,
    now = Date.now(),
    socketId?: string,
  ): IncidentResult<{ incident: IncidentInfo; changed: boolean }> {
    const record = this.incidents.get(shareToken);
    if (!record) return { ok: false, reason: 'not_found' };
    if (record.status === 'ended') return { ok: false, reason: 'ended' };

    const participant = record.participants.get(participantId);
    if (!participant) return { ok: false, reason: 'unauthorized' };
    if (participant.status === 'left') return { ok: false, reason: 'left' };

    const reason: 'denied' | 'error' | 'unsupported' =
      payload?.reason === 'denied' || payload?.reason === 'unsupported' ? payload.reason : 'error';

    if (socketId) {
      participant.socketLocationStates.set(socketId, { status: 'unavailable', reason });
      // Do NOT let a denied tab override another connected tab that is actively sending locations.
      const hasAvailableTab = Array.from(participant.socketLocationStates.values()).some(
        (s) => s.status === 'available',
      );
      if (hasAvailableTab) {
        return { ok: true, incident: this.snapshot(record, now), changed: false };
      }
    }

    if (participant.locationStatus === 'unavailable' && participant.locationUnavailableReason === reason) {
      return { ok: true, incident: this.snapshot(record, now), changed: false };
    }

    participant.locationStatus = 'unavailable';
    participant.locationUnavailableReason = reason;
    participant.lastSeenAt = now;
    this.appendEvent(record, 'location_unavailable', now, participant, { reason });

    return { ok: true, incident: this.snapshot(record, now), changed: true };
  }

  private allocateDisplayName(record: IncidentRecord, rawName: string, excludeId?: string): string {
    const taken = new Set<string>();
    for (const p of record.participants.values()) {
      if (p.id === excludeId) continue;
      taken.add(p.name.toLowerCase());
    }
    if (!taken.has(rawName.toLowerCase())) return rawName;
    let n = 2;
    while (taken.has(`${rawName} (${n})`.toLowerCase())) n++;
    return `${rawName} (${n})`;
  }

  private recomputeLocationStatus(
    record: IncidentRecord,
    participant: ParticipantRecord,
    now: number,
  ): boolean {
    if (participant.socketLocationStates.size === 0) return false;
    let hasAvailable = false;
    let unavailableReason: 'denied' | 'error' | 'unsupported' | undefined;
    for (const state of participant.socketLocationStates.values()) {
      if (state.status === 'available') {
        hasAvailable = true;
        break;
      }
      unavailableReason = state.reason ?? unavailableReason;
    }
    if (hasAvailable) {
      if (participant.locationStatus !== 'available') {
        participant.locationStatus = 'available';
        participant.locationUnavailableReason = undefined;
        return true;
      }
      return false;
    }
    // Only unavailable tabs remain: keep participant.location so its age continues to grow,
    // and mark locationStatus unavailable so it is never shown as live.
    if (participant.locationStatus !== 'unavailable' || participant.locationUnavailableReason !== unavailableReason) {
      participant.locationStatus = 'unavailable';
      participant.locationUnavailableReason = unavailableReason ?? 'error';
      participant.lastSeenAt = now;
      this.appendEvent(record, 'location_unavailable', now, participant, {
        reason: participant.locationUnavailableReason,
      });
      return true;
    }
    return false;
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
    extra?: { deviceId?: string; message?: string; location?: IncidentLocationEventData; reason?: string },
  ): void {
    const event: IncidentEvent = {
      seq: record.nextSeq++,
      type,
      timestamp,
      ...(participant ? { participantId: participant.id, participantName: participant.name } : {}),
      ...(extra?.deviceId ? { deviceId: extra.deviceId } : {}),
      ...(extra?.message ? { message: extra.message } : {}),
      ...(extra?.location ? { location: { ...extra.location } } : {}),
      ...(extra?.reason ? { reason: extra.reason } : {}),
    };
    record.events.push(event);
  }

  private snapshot(record: IncidentRecord, serverTime = Date.now()): IncidentInfo {
    const participants: IncidentParticipant[] = Array.from(record.participants.values()).map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      joinedAt: p.joinedAt,
      lastSeenAt: p.lastSeenAt,
      locationStatus: p.locationStatus,
      ...(p.locationUnavailableReason ? { locationUnavailableReason: p.locationUnavailableReason } : {}),
      location: p.location ? { ...p.location } : null,
    }));
    return {
      shareToken: record.shareToken,
      status: record.status,
      createdAt: record.createdAt,
      endedAt: record.endedAt,
      serverTime,
      simulatorConnected: this.simulatorConnected,
      participants,
      events: record.events.map((e) => ({
        ...e,
        ...(e.location ? { location: { ...e.location } } : {}),
      })),
    };
  }
}
