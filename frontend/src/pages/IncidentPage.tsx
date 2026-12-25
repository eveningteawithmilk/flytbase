import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { io, type Socket } from 'socket.io-client';
import {
  DEVICES_TOPIC,
  DRONE_ATTRIBUTES,
  INCIDENT_EVENTS,
  topic,
} from '@cockpit/protocol';
import type {
  BatteryPayload,
  DeviceInfo,
  FlightStatusPayload,
  GlobalPositionPayload,
  IncidentInfo,
  JoinIncidentResponse,
  VideoPayload,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { playWhep, type WhepState } from '../components/whep';
import { config } from '../config';

interface SavedParticipant {
  participantId: string;
  participantToken: string;
  name: string;
}

interface DroneFeed {
  battery?: BatteryPayload;
  flight_status?: FlightStatusPayload;
  global_position?: GlobalPositionPayload;
  video?: VideoPayload;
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

function IncidentVideo({ url, name }: { url: string | null; name: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<WhepState>('connecting');

  useEffect(() => {
    const el = videoRef.current;
    if (!url || !el) return;
    return playWhep(url, el, setState);
  }, [url]);

  return (
    <div className="incident-video-card">
      <div className="video-header">
        <span>FPV · {name}</span>
        <span className={`muted video-state video-state-${url ? (state === 'playing' ? 'live' : state) : 'off'}`}>
          {!url ? 'off' : state === 'playing' ? 'live' : state}
        </span>
      </div>
      {url ? (
        <video ref={videoRef} autoPlay muted playsInline className="video-player" />
      ) : (
        <div className="video-placeholder">Video off</div>
      )}
    </div>
  );
}

export function IncidentPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [incident, setIncident] = useState<IncidentInfo | null>(null);
  const [phase, setPhase] = useState<'loading' | 'active' | 'not_found' | 'ended'>('loading');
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
  const [feeds, setFeeds] = useState<Record<string, DroneFeed>>({});
  const [selectedDroneId, setSelectedDroneId] = useState<string | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const subscribedRef = useRef<Set<string>>(new Set());

  const ownerToken = token ? localStorage.getItem(`incident-owner:${token}`) : null;
  const shareUrl = `${window.location.origin}/incident/${token}`;

  const teardownLiveAccess = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.removeAllListeners();
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    subscribedRef.current.clear();
    setDevices([]);
    setFeeds({});
    setSelectedDroneId(null);
  }, []);

  const markEnded = useCallback(() => {
    teardownLiveAccess();
    if (token) localStorage.removeItem(`incident-participant:${token}`);
    setParticipant(null);
    setPhase('ended');
  }, [teardownLiveAccess, token]);

  // Initial status fetch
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

  // Connect to /incident namespace while joined and active
  useEffect(() => {
    if (phase !== 'active' || !participant || !token) {
      return;
    }

    const socket = io(`${config.apiUrl}/incident`, {
      auth: { shareToken: token, participantToken: participant.participantToken },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      socket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: DEVICES_TOPIC });
      for (const t of subscribedRef.current) {
        socket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: t });
      }
    });

    socket.on(INCIDENT_EVENTS.STATE, (next: IncidentInfo) => {
      setIncident(next);
      if (next.status === 'ended') {
        markEnded();
      }
    });

    socket.on(INCIDENT_EVENTS.ENDED, () => {
      markEnded();
    });

    socket.on('connect_error', (err: Error) => {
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

    socket.onAny((event: string, payload: unknown) => {
      if (event === DEVICES_TOPIC && Array.isArray(payload)) {
        const list = payload as DeviceInfo[];
        setDevices(list);
        const drones = list.filter((d) => d.type === 'drone');
        if (drones.length > 0) {
          setSelectedDroneId((prev) => (prev && drones.some((d) => d.id === prev) ? prev : drones[0].id));
        }
        return;
      }
      const parts = event.split('/');
      if (parts.length === 4 && parts[2] === 'telemetry') {
        const deviceId = parts[1];
        const attr = parts[3] as keyof DroneFeed;
        if (attr === 'battery' || attr === 'flight_status' || attr === 'global_position' || attr === 'video') {
          setFeeds((prev) => ({
            ...prev,
            [deviceId]: { ...prev[deviceId], [attr]: payload },
          }));
        }
      }
    });

    return () => {
      teardownLiveAccess();
    };
  }, [phase, participant, token, markEnded, teardownLiveAccess]);

  // Subscribe to telemetry for drones in the device list
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || phase !== 'active' || !participant) return;

    const drones = devices.filter((d) => d.type === 'drone');
    const wanted = new Set<string>();
    for (const d of drones) {
      for (const attr of DRONE_ATTRIBUTES) {
        if (attr === 'battery' || attr === 'flight_status' || attr === 'global_position' || attr === 'video') {
          wanted.add(topic(config.orgId, d.id, attr));
        }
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
      const msg = (err as Error).message;
      if (msg.toLowerCase().includes('ended')) {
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

  const drones = devices.filter((d) => d.type === 'drone');
  const selectedDrone = drones.find((d) => d.id === selectedDroneId) ?? drones[0] ?? null;
  const selectedFeed = selectedDrone ? feeds[selectedDrone.id] : undefined;

  return (
    <div className="incident-page">
      <header className="cockpit-top">
        <div className="brand">
          <Link to="/" className="incident-back">FlytBase Cockpit</Link>
          <span className="muted"> / Incident</span>
        </div>
        <div className="top-right">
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
                <div className="panel">
                  <div className="panel-title">
                    <h2>Live view</h2>
                    <span className="pill pill-in_flight">{participant.name}</span>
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
                  {selectedDrone && (
                    <>
                      <dl className="telemetry incident-telemetry">
                        <div className="telemetry-row">
                          <dt>Status</dt>
                          <dd>{selectedFeed?.flight_status?.flight_status ?? '—'}</dd>
                        </div>
                        <div className="telemetry-row">
                          <dt>Battery</dt>
                          <dd>
                            {selectedFeed?.battery?.percent !== undefined
                              ? `${Math.round(selectedFeed.battery.percent)} %`
                              : '—'}
                          </dd>
                        </div>
                        <div className="telemetry-row">
                          <dt>Altitude</dt>
                          <dd>
                            {selectedFeed?.global_position?.position.height !== undefined
                              ? `${selectedFeed.global_position.position.height.toFixed(1)} m`
                              : '—'}
                          </dd>
                        </div>
                        <div className="telemetry-row">
                          <dt>Speed</dt>
                          <dd>
                            {selectedFeed?.global_position?.speed.horizontal !== undefined
                              ? `${selectedFeed.global_position.speed.horizontal.toFixed(1)} m/s`
                              : '—'}
                          </dd>
                        </div>
                      </dl>
                      <IncidentVideo
                        url={selectedFeed?.video?.enabled ? selectedFeed.video.url : null}
                        name={selectedDrone.name}
                      />
                    </>
                  )}
                  {error && <p className="incident-error">{error}</p>}
                </div>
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
                    {incident.participants.map((p) => (
                      <li key={p.id} className="incident-row">
                        <span>{p.name}</span>
                        <span className={`badge badge-status-${p.status}`}>{p.status}</span>
                      </li>
                    ))}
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
                      <span className="incident-event-name">{ev.participantName ?? ''}</span>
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
