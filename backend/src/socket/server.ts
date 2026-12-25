import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { CLIENT_EVENTS, INCIDENT_EVENTS, SIM_EVENTS, isLowBattery, movedMeaningfully, parseTopic } from '@cockpit/protocol';
import type {
  AlertPayload,
  BatteryPayload,
  Command,
  CommandAck,
  FlightStatusPayload,
  GlobalPositionPayload,
  IncidentInfo,
  IncidentTelemetryMessage,
  LocationUnavailablePayload,
  LocationUpdatePayload,
  PublishMessage,
  TimeSyncResponse,
} from '@cockpit/protocol';
import type { RetainedStore } from './retained.js';
import type { FaultController } from '../control/faults.js';
import type { IncidentStore } from '../incidents/store.js';

export interface SocketDeps {
  simSharedSecret: string;
  corsOrigin: string[];
  retained: RetainedStore;
  incidents: IncidentStore;
  onCommand: (cmd: Command) => Promise<CommandAck>;
  onSimStatus: (connected: boolean) => void;
  /** Set after construction so the controller can kick sockets through the hub. */
  faults?: () => FaultController | undefined;
}

export interface SocketHub {
  io: Server;
  publish: (msg: PublishMessage) => void;
  kickClients: () => void;
  kickSimulator: () => void;
  emitIncidentState: (shareToken: string, incident: IncidentInfo) => void;
  disconnectIncidentSockets: (socketIds: string[]) => void;
  endIncident: (shareToken: string, incident: IncidentInfo) => void;
}

function incidentRoom(shareToken: string): string {
  return `incident:${shareToken}`;
}

export function attachSocket(httpServer: HttpServer, deps: SocketDeps): SocketHub {
  const origin = deps.corsOrigin.includes('*') ? '*' : deps.corsOrigin;
  const io = new Server(httpServer, { cors: { origin } });
  const incidentNs = io.of('/incident');

  const faults = () => deps.faults?.();
  const lastDroneStatus = new Map<string, string>();
  const lastDronePosition = new Map<string, { latitude: number; longitude: number }>();
  const lowBatteryWarned = new Set<string>();

  const emitIncidentUpdates = (updates: Array<{ shareToken: string; incident: IncidentInfo }>) => {
    for (const u of updates) {
      incidentNs.to(incidentRoom(u.shareToken)).emit(INCIDENT_EVENTS.STATE, u.incident);
    }
  };

  const trackDroneActivity = (msg: PublishMessage, receivedAt: number) => {
    const parsed = parseTopic(msg.topic);
    if (!parsed) return;
    const { deviceId, attribute } = parsed;

    if (attribute === 'flight_status') {
      const p = msg.payload as Partial<FlightStatusPayload> | null;
      if (p && typeof p.flight_status === 'string') {
        const prev = lastDroneStatus.get(deviceId);
        if (prev !== p.flight_status) {
          lastDroneStatus.set(deviceId, p.flight_status);
          if (prev !== undefined) {
            emitIncidentUpdates(
              deps.incidents.recordSystemEvent(
                'drone_status',
                {
                  deviceId,
                  message: `${prev} → ${p.flight_status}`,
                  location: lastDronePosition.get(deviceId),
                },
                receivedAt,
              ),
            );
          }
        }
      }
    } else if (attribute === 'global_position') {
      const p = msg.payload as Partial<GlobalPositionPayload> | null;
      const lat = p?.position?.latitude;
      const lng = p?.position?.longitude;
      if (typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)) {
        const prev = lastDronePosition.get(deviceId);
        const next = { latitude: lat, longitude: lng };
        if (movedMeaningfully(prev, next)) {
          lastDronePosition.set(deviceId, next);
          emitIncidentUpdates(
            deps.incidents.recordSystemEvent('drone_position', { deviceId, location: next }, receivedAt),
          );
        }
      }
    } else if (attribute === 'alerts') {
      const p = msg.payload as Partial<AlertPayload> | null;
      if (p && typeof p.message === 'string') {
        emitIncidentUpdates(
          deps.incidents.recordSystemEvent(
            'drone_alert',
            { deviceId, reason: p.level ?? 'warning', message: p.message },
            receivedAt,
          ),
        );
      }
    } else if (attribute === 'battery') {
      const p = msg.payload as Partial<BatteryPayload> | null;
      if (typeof p?.percent === 'number' && Number.isFinite(p.percent)) {
        if (isLowBattery(p.percent) && !lowBatteryWarned.has(deviceId)) {
          lowBatteryWarned.add(deviceId);
          emitIncidentUpdates(
            deps.incidents.recordSystemEvent(
              'drone_alert',
              {
                deviceId,
                reason: 'low_battery_early',
                message: `Low battery (${Math.round(p.percent)}%)`,
              },
              receivedAt,
            ),
          );
        } else if (!isLowBattery(p.percent)) {
          lowBatteryWarned.delete(deviceId);
        }
      }
    }
  };

  const publish = (msg: PublishMessage) => {
    const f = faults();
    const parsed = parseTopic(msg.topic);
    if (parsed && f?.isDronePoweredOff(parsed.deviceId)) return;
    if (f?.shouldDrop(msg.topic)) return;
    const receivedAt = Date.now();
    if (!msg.topic.endsWith('/alerts')) deps.retained.set(msg.topic, msg.payload, receivedAt);
    trackDroneActivity(msg, receivedAt);
    const envelope: IncidentTelemetryMessage = { topic: msg.topic, payload: msg.payload, receivedAt };
    const emit = () => {
      io.of('/').to(msg.topic).emit(msg.topic, msg.payload);
      incidentNs.to(msg.topic).emit(INCIDENT_EVENTS.TELEMETRY, envelope);
    };
    const delay = f?.delayFor() ?? 0;
    if (delay > 0) setTimeout(emit, delay);
    else emit();
  };

  io.of('/').use((_socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    next();
  });

  io.of('/').on('connection', (socket) => {
    socket.on(CLIENT_EVENTS.SUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string') return;
      socket.join(topic);
      const last = deps.retained.get(topic);
      if (last !== undefined) socket.emit(topic, last);
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(CLIENT_EVENTS.COMMAND, async (cmd: Command, ack?: (a: CommandAck) => void) => {
      const reply = (a: CommandAck) => ack?.(a);
      if (!cmd || typeof cmd.deviceId !== 'string' || typeof cmd.type !== 'string') {
        return reply({ ok: false, error: 'invalid command' });
      }
      reply(await deps.onCommand(cmd));
    });
  });

  incidentNs.use((socket, next) => {
    const shareToken = typeof socket.handshake.auth?.shareToken === 'string' ? socket.handshake.auth.shareToken : '';
    const participantToken =
      typeof socket.handshake.auth?.participantToken === 'string' ? socket.handshake.auth.participantToken : '';
    const res = deps.incidents.onSocketConnect(shareToken, participantToken, socket.id);
    if (!res.ok) return next(new Error(res.reason));
    socket.data.shareToken = shareToken;
    socket.data.participantId = res.participantId;
    socket.data.initialIncident = res.incident;
    socket.data.changed = res.changed;
    next();
  });

  incidentNs.on('connection', (socket) => {
    const shareToken = socket.data.shareToken as string;
    const participantId = socket.data.participantId as string;
    const room = incidentRoom(shareToken);
    socket.join(room);

    if (socket.data.changed) {
      incidentNs.to(room).emit(INCIDENT_EVENTS.STATE, socket.data.initialIncident);
    } else {
      socket.emit(INCIDENT_EVENTS.STATE, socket.data.initialIncident);
    }

    socket.on(INCIDENT_EVENTS.SUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string') return;
      if (!deps.incidents.isActive(shareToken)) {
        socket.emit(INCIDENT_EVENTS.ENDED, { shareToken });
        socket.disconnect(true);
        return;
      }
      socket.join(topic);
      const entry = deps.retained.getEntry(topic);
      if (entry !== undefined) {
        const envelope: IncidentTelemetryMessage = { topic, payload: entry.payload, receivedAt: entry.receivedAt };
        socket.emit(INCIDENT_EVENTS.TELEMETRY, envelope);
      }
    });

    socket.on(INCIDENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(INCIDENT_EVENTS.TIME_SYNC, (ack?: (res: TimeSyncResponse) => void) => {
      ack?.({ serverTime: Date.now() });
    });

    socket.on(
      INCIDENT_EVENTS.LOCATION,
      (payload: Partial<LocationUpdatePayload>, ack?: (res: { ok: boolean; error?: string }) => void) => {
        const res = deps.incidents.updateLocation(shareToken, participantId, payload, Date.now(), socket.id);
        if (!res.ok) {
          ack?.({ ok: false, error: res.reason });
          if (res.reason === 'ended') {
            socket.emit(INCIDENT_EVENTS.ENDED, { shareToken });
            socket.disconnect(true);
          }
          return;
        }
        if (res.changed) {
          incidentNs.to(room).emit(INCIDENT_EVENTS.STATE, res.incident);
        }
        ack?.({ ok: true });
      },
    );

    socket.on(
      INCIDENT_EVENTS.LOCATION_UNAVAILABLE,
      (payload: Partial<LocationUnavailablePayload>, ack?: (res: { ok: boolean; error?: string }) => void) => {
        const res = deps.incidents.markLocationUnavailable(shareToken, participantId, payload, Date.now(), socket.id);
        if (!res.ok) {
          ack?.({ ok: false, error: res.reason });
          if (res.reason === 'ended') {
            socket.emit(INCIDENT_EVENTS.ENDED, { shareToken });
            socket.disconnect(true);
          }
          return;
        }
        if (res.changed) {
          incidentNs.to(room).emit(INCIDENT_EVENTS.STATE, res.incident);
        }
        ack?.({ ok: true });
      },
    );

    socket.on('disconnect', () => {
      const updated = deps.incidents.onSocketDisconnect(shareToken, participantId, socket.id);
      if (updated) incidentNs.to(room).emit(INCIDENT_EVENTS.STATE, updated);
    });
  });

  const sim = io.of('/sim');
  sim.use((socket, next) => {
    if (socket.handshake.auth?.secret !== deps.simSharedSecret) return next(new Error('unauthorized'));
    if (faults()?.simRefused()) return next(new Error('unavailable'));
    next();
  });
  sim.on('connection', (socket) => {
    deps.onSimStatus(true);
    emitIncidentUpdates(deps.incidents.setSimulatorConnected(true));
    socket.on(SIM_EVENTS.PUBLISH, (msg: PublishMessage) => {
      if (msg && typeof msg.topic === 'string') publish(msg);
    });
    socket.on('disconnect', () => {
      const connected = sim.sockets.size > 0;
      deps.onSimStatus(connected);
      emitIncidentUpdates(deps.incidents.setSimulatorConnected(connected));
    });
  });

  return {
    io,
    publish,
    kickClients: () => io.of('/').disconnectSockets(true),
    kickSimulator: () => sim.disconnectSockets(true),
    emitIncidentState: (shareToken, incident) => {
      incidentNs.to(incidentRoom(shareToken)).emit(INCIDENT_EVENTS.STATE, incident);
    },
    disconnectIncidentSockets: (socketIds) => {
      for (const id of socketIds) {
        incidentNs.sockets.get(id)?.disconnect(true);
      }
    },
    endIncident: (shareToken, incident) => {
      const room = incidentRoom(shareToken);
      incidentNs.to(room).emit(INCIDENT_EVENTS.STATE, incident);
      incidentNs.to(room).emit(INCIDENT_EVENTS.ENDED, { shareToken, endedAt: incident.endedAt });
      incidentNs.in(room).disconnectSockets(true);
    },
  };
}
