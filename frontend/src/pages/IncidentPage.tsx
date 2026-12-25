import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { io, type Socket } from 'socket.io-client';
import {
  DEVICES_TOPIC,
  DRONE_ATTRIBUTES,
  INCIDENT_EVENTS,
  LOCATION_THRESHOLDS,
  createClockSyncState,
  estimateServerNow,
  formatLocationAge,
  getFreshnessState,
  getLocationAgeMs,
  getLocationState,
  getVideoFreshnessState,
  getWarningFreshness,
  isLowBattery,
  topic,
  updateClockSync,
} from '@cockpit/protocol';
import type {
  AlertPayload,
  BatteryPayload,
  ClockSyncState,
  DeviceInfo,
  FlightStatusPayload,
  FreshnessState,
  GlobalPositionPayload,
  IncidentInfo,
  IncidentTelemetryMessage,
  JoinIncidentResponse,
  LocationUpdatePayload,
  TimeSyncResponse,
  VideoPayload,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { IncidentMap, type IncidentMapDrone, type IncidentMapMarker } from '../components/IncidentMap';
import { playWhep, type WhepState } from '../components/whep';
import { config } from '../config';

interface SavedParticipant {
  participantId: string;
  participantToken: string;
  name: string;
}

interface ReceivedValue<T = unknown> {
  payload: T;
  receivedAt: number;
}

interface DroneFeed {
  heartbeat?: ReceivedValue<Record<string, unknown>>;
  battery?: ReceivedValue<BatteryPayload>;
  attitude?: ReceivedValue<Record<string, unknown>>;
  flight_status?: ReceivedValue<FlightStatusPayload>;
  global_position?: ReceivedValue<GlobalPositionPayload>;
  video?: ReceivedValue<VideoPayload>;
  alerts?: Array<ReceivedValue<AlertPayload>>;
  [extra: string]: unknown;
}

function getOrCreateClientKey(shareToken: string): string {
  const key = `incident-client-key:${shareToken}`;
  const existing = localStorage.getItem(key);
  if (existing) return existing;
  const created =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  localStorage.setItem(key, created);
  return created;
}

function loadSavedParticipant(shareToken: string): SavedParticipant | null {
  try {
    const raw = localStorage.getItem(`incident-participant:${shareToken}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedParticipant>;
    if (
      typeof parsed.participantId === 'string' &&
      typeof parsed.participantToken === 'string' &&
      typeof parsed.name === 'string'
    ) {
      return parsed as SavedParticipant;
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function flattenFields(value: unknown, prefix = ''): Array<{ key: string; val: string }> {
  if (value === null || value === undefined) return prefix ? [{ key: prefix, val: '—' }] : [];
  if (typeof value === 'boolean') return [{ key: prefix, val: value ? 'yes' : 'no' }];
  if (typeof value === 'number') {
    const formatted = Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/\.?0+$/, '');
    return [{ key: prefix, val: formatted }];
  }
  if (typeof value === 'string') return [{ key: prefix, val: value }];
  if (Array.isArray(value)) {
    return [{ key: prefix, val: JSON.stringify(value) }];
  }
  if (typeof value === 'object') {
    const rows: Array<{ key: string; val: string }> = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      rows.push(...flattenFields(v, prefix ? `${prefix}.${k}` : k));
    }
    return rows;
  }
  return [{ key: prefix, val: String(value) }];
}

function DynamicFields({ data }: { data: Array<{ key: string; val: string }> }) {
  if (data.length === 0) return <p className="muted incident-empty-text">No data yet</p>;
  return (
    <dl className="telemetry incident-telemetry-dense">
      {data.map((row) => (
        <div key={row.key} className="telemetry-row">
          <dt>{row.key}</dt>
          <dd>{row.val}</dd>
        </div>
      ))}
    </dl>
  );
}

function FreshnessBadge({ state, ageMs }: { state: FreshnessState; ageMs?: number | null }) {
  return (
    <span className={`badge badge-status-${state}`}>
      {state}
      {typeof ageMs === 'number' && state !== 'unavailable' ? ` · ${formatLocationAge(ageMs)}` : ''}
    </span>
  );
}

function IncidentVideo({
  url,
  name,
  removed,
  viewerConnected,
  simulatorConnected,
  localNow,
}: {
  url: string | null;
  name: string;
  removed: boolean;
  viewerConnected: boolean;
  simulatorConnected: boolean;
  localNow: number;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [whepState, setWhepState] = useState<WhepState>('connecting');
  const [lastFrameAtMs, setLastFrameAtMs] = useState<number | null>(null);

  const hasSource = !removed && !!url;

  useEffect(() => {
    const el = videoRef.current;
    if (!hasSource || !el || !url) {
      setLastFrameAtMs(null);
      setWhepState('connecting');
      return;
    }
    setLastFrameAtMs(null);
    return playWhep(
      url,
      el,
      (nextState) => {
        setWhepState(nextState);
        // After a reconnect (or while connecting), do NOT show live until a new frame arrives.
        if (nextState === 'connecting' || nextState === 'reconnecting') {
          setLastFrameAtMs(null);
        }
      },
      (frameAtMs) => {
        setLastFrameAtMs(frameAtMs);
      },
    );
  }, [hasSource, url]);

  const freshness = getVideoFreshnessState({
    hasSource,
    removed,
    viewerConnected,
    simulatorConnected,
    connectingOrReconnecting: whepState === 'connecting' || whepState === 'reconnecting',
    lastFrameAtMs,
    nowMs: localNow,
  });

  const frameAgeMs = lastFrameAtMs !== null ? Math.max(0, localNow - lastFrameAtMs) : null;

  return (
    <div className="incident-section">
      <div className="panel-title">
        <h3>Video</h3>
        <FreshnessBadge state={freshness} ageMs={freshness === 'disconnected' ? null : frameAgeMs} />
      </div>
      <div className="incident-video-card">
        <div className="video-header">
          <span>FPV · {name}</span>
          <span className="muted" style={{ fontSize: 11 }}>{hasSource ? whepState : 'no source'}</span>
        </div>
        {hasSource ? (
          <video ref={videoRef} autoPlay muted playsInline className="video-player" />
        ) : (
          <div className="video-placeholder">{removed ? 'Drone removed' : 'Video off'}</div>
        )}
      </div>
    </div>
  );
}

export function IncidentPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [searchParams] = useSearchParams();
  const initialFakeLat = searchParams.get('fakeLat');
  const initialFakeLng = searchParams.get('fakeLng');
  const hasUrlFake = initialFakeLat !== null && initialFakeLng !== null;

  const [incident, setIncident] = useState<IncidentInfo | null>(null);
  const [phase, setPhase] = useState<'loading' | 'active' | 'not_found' | 'ended'>('loading');
  const [viewerConnected, setViewerConnected] = useState(false);
  const [clockSync, setClockSync] = useState<ClockSyncState>(() => createClockSyncState());
  const [localNow, setLocalNow] = useState(() => Date.now());
  const [name, setName] = useState('');
  const [joining, setJoining] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [participant, setParticipant] = useState<SavedParticipant | null>(() =>
    token ? loadSavedParticipant(token) : null,
  );
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [knownDrones, setKnownDrones] = useState<Record<string, DeviceInfo>>({});
  const [feeds, setFeeds] = useState<Record<string, DroneFeed>>({});
  const [selectedDroneId, setSelectedDroneId] = useState<string | null>(null);

  // Fake location controls for multi-window testing
  const [useFakeLocation, setUseFakeLocation] = useState(hasUrlFake);
  const [fakeLat, setFakeLat] = useState(initialFakeLat ?? '18.5204');
  const [fakeLng, setFakeLng] = useState(initialFakeLng ?? '73.8567');
  const [pauseLocation, setPauseLocation] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const subscribedRef = useRef<Set<string>>(new Set());
  const clockSyncRef = useRef<ClockSyncState>(createClockSyncState());
  const lastReadingRef = useRef<{ latitude: number; longitude: number; accuracy?: number; timestamp: number } | null>(null);
  const syncTimersRef = useRef<number[]>([]);

  const ownerToken = token ? localStorage.getItem(`incident-owner:${token}`) : null;
  const shareUrl = `${window.location.origin}/incident/${token}`;
  const simulatorConnected = incident?.simulatorConnected ?? false;

  const clearSyncTimers = useCallback(() => {
    for (const id of syncTimersRef.current) window.clearTimeout(id);
    syncTimersRef.current = [];
  }, []);

  const teardownLiveAccess = useCallback(() => {
    clearSyncTimers();
    if (socketRef.current) {
      socketRef.current.removeAllListeners();
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    subscribedRef.current.clear();
    setViewerConnected(false);
    setDevices([]);
    setKnownDrones({});
    setFeeds({});
    setSelectedDroneId(null);
  }, [clearSyncTimers]);

  const markEnded = useCallback(() => {
    teardownLiveAccess();
    if (token) localStorage.removeItem(`incident-participant:${token}`);
    setParticipant(null);
    setPhase('ended');
  }, [teardownLiveAccess, token]);

  const emitLocation = useCallback((reading: { latitude: number; longitude: number; accuracy?: number; timestamp: number }) => {
    const socket = socketRef.current;
    if (!socket?.connected) return;
    lastReadingRef.current = reading;
    const payload: LocationUpdatePayload = {
      latitude: reading.latitude,
      longitude: reading.longitude,
      ...(reading.accuracy !== undefined ? { accuracy: reading.accuracy } : {}),
      clientTimestamp: reading.timestamp,
      readingAgeMs: Math.max(0, Date.now() - reading.timestamp),
    };
    socket.emit(INCIDENT_EVENTS.LOCATION, payload);
  }, []);

  const runTimeSync = useCallback((socket: Socket) => {
    clearSyncTimers();
    clockSyncRef.current = createClockSyncState();
    setClockSync(clockSyncRef.current);

    const sampleOnce = () => {
      if (!socket.connected) return;
      const sentMs = Date.now();
      socket.emit(INCIDENT_EVENTS.TIME_SYNC, (res: TimeSyncResponse | undefined) => {
        if (!res || typeof res.serverTime !== 'number') return;
        const receivedMs = Date.now();
        const next = updateClockSync(clockSyncRef.current, {
          sentMs,
          receivedMs,
          serverTimeMs: res.serverTime,
        });
        clockSyncRef.current = next;
        setClockSync(next);
      });
    };

    sampleOnce();
    syncTimersRef.current = [
      window.setTimeout(sampleOnce, 300),
      window.setTimeout(sampleOnce, 800),
    ];
  }, [clearSyncTimers]);

  useEffect(() => {
    const id = window.setInterval(() => setLocalNow(Date.now()), LOCATION_THRESHOLDS.AGE_TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!token) {
      setPhase('not_found');
      return;
    }
    let cancelled = false;
    setPhase('loading');
    setError(null);
    apiFetch<{ incident: IncidentInfo }>(`/api/incidents/${encodeURIComponent(token)}`)
      .then((res) => {
        if (cancelled) return;
        setIncident(res.incident);
        setPhase('active');
      })
      .catch((err: Error) => {
        if (cancelled) return;
        if (err.message.toLowerCase().includes('ended')) {
          markEnded();
        } else {
          teardownLiveAccess();
          setPhase('not_found');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, markEnded, teardownLiveAccess]);

  useEffect(() => {
    if (phase !== 'active' || !participant || !token) return;

    const socket = io(`${config.apiUrl}/incident`, {
      auth: { shareToken: token, participantToken: participant.participantToken },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setViewerConnected(true);
      runTimeSync(socket);
      socket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: DEVICES_TOPIC });
      for (const t of subscribedRef.current) {
        socket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: t });
      }
    });

    socket.on('disconnect', () => {
      setViewerConnected(false);
    });

    socket.on(INCIDENT_EVENTS.STATE, (next: IncidentInfo) => {
      setIncident(next);
      if (next.status === 'ended') markEnded();
    });

    socket.on(INCIDENT_EVENTS.ENDED, () => {
      markEnded();
    });

    socket.on(INCIDENT_EVENTS.TELEMETRY, (env: IncidentTelemetryMessage) => {
      if (!env || typeof env.topic !== 'string') return;
      if (env.topic === DEVICES_TOPIC && Array.isArray(env.payload)) {
        const list = env.payload as DeviceInfo[];
        setDevices(list);
        const drones = list.filter((d) => d.type === 'drone');
        if (drones.length > 0) {
          setKnownDrones((prev) => {
            const next = { ...prev };
            for (const d of drones) next[d.id] = d;
            return next;
          });
          setSelectedDroneId((prev) => prev ?? drones[0].id);
        }
        return;
      }
      const parts = env.topic.split('/');
      if (parts.length !== 4 || parts[2] !== 'telemetry') return;
      const deviceId = parts[1];
      const attr = parts[3];
      const entry: ReceivedValue = { payload: env.payload, receivedAt: env.receivedAt };

      setFeeds((prev) => {
        const cur = prev[deviceId] ?? {};
        if (attr === 'alerts') {
          const existing = cur.alerts ?? [];
          return {
            ...prev,
            [deviceId]: { ...cur, alerts: [entry as ReceivedValue<AlertPayload>, ...existing].slice(0, 20) },
          };
        }
        return { ...prev, [deviceId]: { ...cur, [attr]: entry } };
      });
    });

    socket.on('connect_error', (err: Error) => {
      setViewerConnected(false);
      if (err.message === 'ended') {
        markEnded();
      } else if (err.message === 'left' || err.message === 'unauthorized') {
        teardownLiveAccess();
        localStorage.removeItem(`incident-participant:${token}`);
        setParticipant(null);
      } else if (err.message === 'not_found') {
        teardownLiveAccess();
        setPhase('not_found');
      }
    });

    return () => {
      teardownLiveAccess();
    };
  }, [phase, participant, token, markEnded, teardownLiveAccess, runTimeSync]);

  // Subscribe to all drone attributes
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || phase !== 'active' || !participant) return;

    const drones = devices.filter((d) => d.type === 'drone');
    const wanted = new Set<string>();
    for (const d of drones) {
      for (const attr of DRONE_ATTRIBUTES) {
        wanted.add(topic(config.orgId, d.id, attr));
      }
    }

    for (const t of wanted) {
      if (!subscribedRef.current.has(t)) {
        subscribedRef.current.add(t);
        if (socket.connected) socket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: t });
      }
    }
    for (const t of Array.from(subscribedRef.current)) {
      if (!wanted.has(t)) {
        subscribedRef.current.delete(t);
        if (socket.connected) socket.emit(INCIDENT_EVENTS.UNSUBSCRIBE, { topic: t });
      }
    }
  }, [devices, phase, participant]);

  // Ask for browser location ONLY AFTER joining (or emit fake location when enabled)
  useEffect(() => {
    if (phase !== 'active' || !participant || !viewerConnected || pauseLocation) return;

    if (useFakeLocation) {
      const sendFake = () => {
        const lat = Number(fakeLat);
        const lng = Number(fakeLng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        emitLocation({ latitude: lat, longitude: lng, accuracy: 5, timestamp: Date.now() });
      };
      sendFake();
      const id = window.setInterval(sendFake, LOCATION_THRESHOLDS.REPORT_INTERVAL_MS);
      return () => window.clearInterval(id);
    }

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      socketRef.current?.emit(INCIDENT_EVENTS.LOCATION_UNAVAILABLE, { reason: 'unsupported' });
      return;
    }

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        emitLocation({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          timestamp: pos.timestamp,
        });
      },
      (err) => {
        const reason = err.code === err.PERMISSION_DENIED ? 'denied' : 'error';
        socketRef.current?.emit(INCIDENT_EVENTS.LOCATION_UNAVAILABLE, { reason });
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 },
    );

    const resendTimer = window.setInterval(() => {
      const latest = lastReadingRef.current;
      if (latest) emitLocation(latest);
    }, LOCATION_THRESHOLDS.REPORT_INTERVAL_MS);

    return () => {
      navigator.geolocation.clearWatch(watchId);
      window.clearInterval(resendTimer);
    };
  }, [phase, participant, viewerConnected, useFakeLocation, fakeLat, fakeLng, pauseLocation, emitLocation]);

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    if (joining || !name.trim()) return;
    setJoining(true);
    setError(null);
    try {
      const clientKey = getOrCreateClientKey(token);
      const res = await apiFetch<JoinIncidentResponse>(`/api/incidents/${encodeURIComponent(token)}/join`, {
        method: 'POST',
        body: { name: name.trim(), clientKey },
      });
      const saved: SavedParticipant = {
        participantId: res.participantId,
        participantToken: res.participantToken,
        name: res.incident.participants.find((p) => p.id === res.participantId)?.name ?? name.trim(),
      };
      localStorage.setItem(`incident-participant:${token}`, JSON.stringify(saved));
      setIncident(res.incident);
      setParticipant(saved);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.toLowerCase().includes('ended')) markEnded();
      else setError(msg);
    } finally {
      setJoining(false);
    }
  };

  const handleLeave = async () => {
    if (!participant || leaving) return;
    setLeaving(true);
    setError(null);
    try {
      const res = await apiFetch<{ incident: IncidentInfo }>(`/api/incidents/${encodeURIComponent(token)}/leave`, {
        method: 'POST',
        headers: { authorization: `Bearer ${participant.participantToken}` },
      });
      setIncident(res.incident);
    } catch (err) {
      if ((err as Error).message.toLowerCase().includes('ended')) {
        markEnded();
        return;
      }
    } finally {
      teardownLiveAccess();
      localStorage.removeItem(`incident-participant:${token}`);
      setParticipant(null);
      setLeaving(false);
    }
  };

  const handleEnd = async () => {
    if (!ownerToken || ending) return;
    setEnding(true);
    setError(null);
    try {
      await apiFetch(`/api/incidents/${encodeURIComponent(token)}/end`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      markEnded();
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.toLowerCase().includes('ended')) markEnded();
      else setError(msg);
    } finally {
      setEnding(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const handleNudge = () => {
    const lat = Number(fakeLat);
    const lng = Number(fakeLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    setFakeLat((lat + 0.0002).toFixed(6));
    setFakeLng((lng + 0.0002).toFixed(6));
  };

  const handleReplayOldReading = () => {
    const old = lastReadingRef.current;
    if (!old) return;
    emitLocation(old);
  };

  const estimatedNow = estimateServerNow(localNow, clockSync);
  const drones = devices.filter((d) => d.type === 'drone');
  const activeDroneIds = useMemo(() => new Set(drones.map((d) => d.id)), [drones]);
  const connectedToDroneSource = viewerConnected && simulatorConnected;

  const mapMarkers: IncidentMapMarker[] = useMemo(() => {
    if (!incident) return [];
    const out: IncidentMapMarker[] = [];
    for (const p of incident.participants) {
      if (!p.location) continue;
      out.push({
        participantId: p.id,
        name: p.name,
        latitude: p.location.latitude,
        longitude: p.location.longitude,
        state: getLocationState(p, estimatedNow, viewerConnected),
        ageMs: getLocationAgeMs(p.location, estimatedNow),
      });
    }
    return out;
  }, [incident, estimatedNow, viewerConnected]);

  const mapDrones: IncidentMapDrone[] = useMemo(() => {
    const out: IncidentMapDrone[] = [];
    for (const d of drones) {
      const feed = feeds[d.id];
      const gp = feed?.global_position;
      const lat = gp?.payload?.position?.latitude;
      const lng = gp?.payload?.position?.longitude;
      if (typeof lat !== 'number' || typeof lng !== 'number') continue;
      const state = getFreshnessState({
        receivedAt: gp?.receivedAt,
        available: true,
        connected: connectedToDroneSource,
        nowMs: estimatedNow,
      });
      out.push({
        droneId: d.id,
        name: d.name,
        latitude: lat,
        longitude: lng,
        flightStatus: feed?.flight_status?.payload?.flight_status ?? 'unknown',
        state,
        ageMs: gp ? Math.max(0, estimatedNow - gp.receivedAt) : 0,
      });
    }
    return out;
  }, [drones, feeds, connectedToDroneSource, estimatedNow]);

  const selectedDrone =
    drones.find((d) => d.id === selectedDroneId) ??
    (selectedDroneId && knownDrones[selectedDroneId] ? knownDrones[selectedDroneId] : null);
  const selectedDroneRemoved = !!selectedDrone && !activeDroneIds.has(selectedDrone.id);
  const selectedFeed = selectedDrone ? feeds[selectedDrone.id] : undefined;

  // Freshness for each of the 5 selected-drone sections
  const stateReceivedAt = selectedFeed?.flight_status?.receivedAt ?? selectedFeed?.heartbeat?.receivedAt;
  const stateFreshness = getFreshnessState({
    receivedAt: stateReceivedAt,
    available: !selectedDroneRemoved && stateReceivedAt !== undefined,
    connected: connectedToDroneSource,
    nowMs: estimatedNow,
  });
  const stateAgeMs = stateReceivedAt !== undefined ? Math.max(0, estimatedNow - stateReceivedAt) : null;

  const telemetryReceivedAt = selectedFeed?.battery?.receivedAt ?? selectedFeed?.attitude?.receivedAt;
  const telemetryFreshness = getFreshnessState({
    receivedAt: telemetryReceivedAt,
    available: !selectedDroneRemoved && telemetryReceivedAt !== undefined,
    connected: connectedToDroneSource,
    nowMs: estimatedNow,
  });
  const telemetryAgeMs = telemetryReceivedAt !== undefined ? Math.max(0, estimatedNow - telemetryReceivedAt) : null;

  const posReceivedAt = selectedFeed?.global_position?.receivedAt;
  const posFreshness = getFreshnessState({
    receivedAt: posReceivedAt,
    available: !selectedDroneRemoved && posReceivedAt !== undefined,
    connected: connectedToDroneSource,
    nowMs: estimatedNow,
  });
  const posAgeMs = posReceivedAt !== undefined ? Math.max(0, estimatedNow - posReceivedAt) : null;

  const warningFreshness = getWarningFreshness({
    droneFreshness: stateFreshness,
    removed: selectedDroneRemoved,
  });
  const alerts = selectedFeed?.alerts ?? [];
  const lowBatteryActive = isLowBattery(selectedFeed?.battery?.payload?.percent);

  const stateRows = useMemo(() => {
    const rows: Array<{ key: string; val: string }> = [];
    if (selectedFeed?.flight_status?.payload) rows.push(...flattenFields(selectedFeed.flight_status.payload, 'flight'));
    if (selectedFeed?.heartbeat?.payload) rows.push(...flattenFields(selectedFeed.heartbeat.payload, 'heartbeat'));
    return rows;
  }, [selectedFeed?.flight_status?.payload, selectedFeed?.heartbeat?.payload]);

  const telemetryRows = useMemo(() => {
    const rows: Array<{ key: string; val: string }> = [];
    if (!selectedFeed) return rows;
    for (const [attr, entry] of Object.entries(selectedFeed)) {
      if (['flight_status', 'heartbeat', 'global_position', 'video', 'alerts'].includes(attr)) continue;
      if (entry && typeof entry === 'object' && 'payload' in entry) {
        rows.push(...flattenFields((entry as ReceivedValue).payload, attr));
      }
    }
    return rows;
  }, [selectedFeed]);

  const positionRows = useMemo(
    () => (selectedFeed?.global_position?.payload ? flattenFields(selectedFeed.global_position.payload) : []),
    [selectedFeed?.global_position?.payload],
  );

  return (
    <div className="incident-page">
      <header className="cockpit-top">
        <div className="brand">
          <Link to="/" className="incident-back">FlytBase Cockpit</Link>
          <span className="muted"> / Incident</span>
        </div>
        <div className="top-right">
          {phase === 'active' && participant && (
            <>
              <span className={`badge badge-${simulatorConnected ? 'connected' : 'disconnected'}`}>
                sim: {simulatorConnected ? 'connected' : 'disconnected'}
              </span>
              <span className={`badge badge-${viewerConnected ? 'connected' : 'disconnected'}`}>
                {viewerConnected ? 'connected' : 'disconnected'}
              </span>
            </>
          )}
          {phase === 'active' && participant && (
            <button type="button" className="btn btn-small" onClick={handleLeave} disabled={leaving}>
              {leaving ? 'Leaving…' : 'Leave'}
            </button>
          )}
          {phase === 'active' && ownerToken && (
            <button type="button" className="btn btn-danger btn-small" onClick={handleEnd} disabled={ending}>
              {ending ? 'Ending…' : 'End incident'}
            </button>
          )}
        </div>
      </header>

      <main className="incident-body">
        {phase === 'loading' && <div className="panel muted">Loading incident…</div>}

        {phase === 'not_found' && (
          <div className="panel incident-center">
            <h2>Incident not found</h2>
            <p className="muted">This link is invalid or the server was restarted.</p>
            <Link to="/" className="btn btn-primary btn-small">Back to cockpit</Link>
          </div>
        )}

        {phase === 'ended' && (
          <div className="panel incident-center">
            <h2>Incident has ended</h2>
            <p className="muted">Access has been closed. Telemetry and video have been stopped for this session.</p>
            <Link to="/" className="btn btn-primary btn-small">Back to cockpit</Link>
          </div>
        )}

        {phase === 'active' && incident && (
          <div className="incident-grid">
            <section className="incident-col">
              <div className="panel">
                <h2>Share link</h2>
                <div className="incident-share">
                  <input type="text" readOnly value={shareUrl} className="incident-input" />
                  <button type="button" className="btn btn-small" onClick={handleCopy}>
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <p className="incident-note muted">
                  Anyone with this link can join with their name. It does not grant owner access.
                </p>
              </div>

              {!participant ? (
                <form className="panel" onSubmit={handleJoin}>
                  <h2>Join incident</h2>
                  <div className="incident-share">
                    <input
                      type="text"
                      placeholder="Your name"
                      maxLength={60}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="incident-input"
                      autoFocus
                    />
                    <button type="submit" className="btn btn-primary btn-small" disabled={joining || !name.trim()}>
                      {joining ? 'Joining…' : 'Join'}
                    </button>
                  </div>
                  {error && <p className="incident-error">{error}</p>}
                </form>
              ) : (
                <>
                  <div className="panel">
                    <div className="panel-title">
                      <h2>Incident map</h2>
                      <span className="muted" style={{ fontSize: 11 }}>
                        offset {Math.round(clockSync.offsetMs)}ms (rtt {Number.isFinite(clockSync.bestRttMs) ? `${Math.round(clockSync.bestRttMs)}ms` : '—'})
                      </span>
                    </div>
                    <IncidentMap markers={mapMarkers} drones={mapDrones} />
                  </div>

                  <div className="panel">
                    <div className="panel-title">
                      <h2>Selected drone</h2>
                      {selectedDrone && (
                        <span className={`badge badge-status-${selectedDroneRemoved ? 'unavailable' : stateFreshness}`}>
                          {selectedDrone.name}{selectedDroneRemoved ? ' · removed' : ''}
                        </span>
                      )}
                    </div>

                    {drones.length > 0 && (
                      <div className="incident-drones">
                        {drones.map((d) => (
                          <button
                            key={d.id}
                            type="button"
                            className={`btn btn-small ${selectedDrone?.id === d.id ? 'btn-primary' : ''}`}
                            onClick={() => setSelectedDroneId(d.id)}
                          >
                            {d.name}
                          </button>
                        ))}
                      </div>
                    )}

                    {selectedDrone ? (
                      <div className="incident-drone-sections">
                        {lowBatteryActive && (
                          <div className="incident-low-battery" data-testid="drone-low-battery-warning">
                            Low battery warning: {Math.round(selectedFeed?.battery?.payload?.percent ?? 0)}% remaining
                          </div>
                        )}

                        <div className="incident-section">
                          <div className="panel-title">
                            <h3>State</h3>
                            <FreshnessBadge state={stateFreshness} ageMs={stateAgeMs} />
                          </div>
                          <DynamicFields data={stateRows} />
                        </div>

                        <div className="incident-section">
                          <div className="panel-title">
                            <h3>Telemetry</h3>
                            <FreshnessBadge state={telemetryFreshness} ageMs={telemetryAgeMs} />
                          </div>
                          <DynamicFields data={telemetryRows} />
                        </div>

                        <div className="incident-section">
                          <div className="panel-title">
                            <h3>Position</h3>
                            <FreshnessBadge state={posFreshness} ageMs={posAgeMs} />
                          </div>
                          <DynamicFields data={positionRows} />
                        </div>

                        <IncidentVideo
                          url={selectedFeed?.video?.payload?.enabled ? selectedFeed.video.payload.url : null}
                          name={selectedDrone.name}
                          removed={selectedDroneRemoved}
                          viewerConnected={viewerConnected}
                          simulatorConnected={simulatorConnected}
                          localNow={localNow}
                        />

                        <div className="incident-section">
                          <div className="panel-title">
                            <h3>Warnings</h3>
                            <FreshnessBadge state={warningFreshness} />
                          </div>
                          {alerts.length === 0 && !lowBatteryActive ? (
                            <p className={warningFreshness === 'live' ? 'muted incident-empty-text' : 'incident-warn-unverified'}>
                              {warningFreshness === 'live'
                                ? 'No warnings'
                                : `No warnings received — status unverified (${warningFreshness})`}
                            </p>
                          ) : (
                            <ul className="incident-list">
                              {alerts.map((a, idx) => (
                                <li key={`${a.receivedAt}-${idx}`} className="incident-row">
                                  <span>{a.payload.message}</span>
                                  <span className="muted incident-age">{formatTime(a.receivedAt)}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    ) : (
                      <p className="muted incident-empty-text">No drones available</p>
                    )}
                    {error && <p className="incident-error">{error}</p>}
                  </div>

                  <div className="panel">
                    <div className="panel-title">
                      <h2>Test location</h2>
                      <label className="incident-check">
                        <input
                          type="checkbox"
                          checked={useFakeLocation}
                          onChange={(e) => setUseFakeLocation(e.target.checked)}
                        />
                        <span>Use fake location</span>
                      </label>
                    </div>
                    <div className="incident-fake-grid">
                      <input
                        type="text"
                        aria-label="Fake latitude"
                        value={fakeLat}
                        onChange={(e) => setFakeLat(e.target.value)}
                        className="incident-input"
                        placeholder="Latitude"
                      />
                      <input
                        type="text"
                        aria-label="Fake longitude"
                        value={fakeLng}
                        onChange={(e) => setFakeLng(e.target.value)}
                        className="incident-input"
                        placeholder="Longitude"
                      />
                    </div>
                    <div className="incident-fake-actions">
                      <button type="button" className="btn btn-small" onClick={handleNudge} disabled={!useFakeLocation}>
                        Nudge
                      </button>
                      <button
                        type="button"
                        className={`btn btn-small ${pauseLocation ? 'btn-primary' : ''}`}
                        onClick={() => setPauseLocation((p) => !p)}
                      >
                        {pauseLocation ? 'Resume updates' : 'Pause updates'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={handleReplayOldReading}
                        disabled={!lastReadingRef.current}
                      >
                        Replay old reading
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>

            <section className="incident-col">
              <div className="panel">
                <div className="panel-title">
                  <h2>Participants</h2>
                  <span className="muted">{incident.participants.length}</span>
                </div>
                {incident.participants.length === 0 ? (
                  <p className="muted">No one has joined yet.</p>
                ) : (
                  <ul className="incident-list">
                    {incident.participants.map((p) => {
                      const locState = getLocationState(p, estimatedNow, viewerConnected);
                      const age = p.location ? formatLocationAge(getLocationAgeMs(p.location, estimatedNow)) : null;
                      return (
                        <li key={p.id} className="incident-row">
                          <div className="incident-person">
                            <span>{p.name}</span>
                            <span className="muted incident-age">
                              {age ? age : p.locationStatus === 'unavailable' ? 'no location' : 'waiting for GPS'}
                            </span>
                          </div>
                          <div className="incident-badges">
                            <span className={`badge badge-status-${locState}`}>{locState}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className="panel">
                <div className="panel-title">
                  <h2>Event log</h2>
                  <span className="muted">{incident.events.length}</span>
                </div>
                <ul className="incident-events">
                  {incident.events.map((ev) => (
                    <li key={ev.seq} className="incident-event-row">
                      <span className="muted">#{ev.seq}</span>
                      <span className="incident-event-type">{ev.type}</span>
                      <span className="incident-event-name">
                        {ev.participantName ?? ev.deviceId ?? ''}
                        {ev.message ? ` ${ev.message}` : ''}
                        {ev.location
                          ? ` (${ev.location.latitude.toFixed(5)}, ${ev.location.longitude.toFixed(5)})`
                          : ev.reason
                            ? ` (${ev.reason})`
                            : ''}
                      </span>
                      <span className="muted incident-event-time">{formatTime(ev.timestamp)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
