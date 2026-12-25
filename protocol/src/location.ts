export const LOCATION_THRESHOLDS = {
  /** How often clients send location updates while active. */
  REPORT_INTERVAL_MS: 3_000,
  /** Age up to which a connected participant's position is considered live. */
  LIVE_MAX_AGE_MS: 5_000,
  /** Age between LIVE_MAX_AGE_MS and DELAYED_MAX_AGE_MS is delayed; older is stale. */
  DELAYED_MAX_AGE_MS: 10_000,
  /** How often the UI refreshes position age labels and freshness states. */
  AGE_TICK_MS: 1_000,
  /** Minimum move distance before recording a new location_updated event. */
  MEANINGFUL_MOVE_METERS: 5,
  /** Clamp incoming readingAgeMs so bogus client values cannot corrupt server timestamps. */
  MAX_READING_AGE_MS: 24 * 60 * 60 * 1_000,
} as const;

export const VIDEO_THRESHOLDS = {
  /** Tighter freshness window for video frames: 0–2s live, 2–5s delayed, >5s stale. */
  LIVE_MAX_AGE_MS: 2_000,
  DELAYED_MAX_AGE_MS: 5_000,
} as const;

export const BATTERY_THRESHOLDS = {
  /** Warn early, before the simulator's 20% low-battery alert / auto-return. */
  LOW_WARNING_PERCENT: 30,
} as const;

export interface FreshnessThresholds {
  LIVE_MAX_AGE_MS: number;
  DELAYED_MAX_AGE_MS: number;
}

export type FreshnessState = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export function getFreshnessState(input: {
  receivedAt: number | null | undefined;
  available: boolean;
  connected: boolean;
  nowMs: number;
  thresholds?: FreshnessThresholds;
}): FreshnessState {
  if (!input.available) return 'unavailable';
  if (!input.connected) return 'disconnected';
  if (typeof input.receivedAt !== 'number' || !Number.isFinite(input.receivedAt)) return 'unavailable';
  const t = input.thresholds ?? LOCATION_THRESHOLDS;
  const ageMs = Math.max(0, input.nowMs - input.receivedAt);
  if (ageMs <= t.LIVE_MAX_AGE_MS) return 'live';
  if (ageMs <= t.DELAYED_MAX_AGE_MS) return 'delayed';
  return 'stale';
}

export function getVideoFreshnessState(input: {
  hasSource: boolean;
  removed?: boolean;
  viewerConnected: boolean;
  simulatorConnected: boolean;
  /** Connecting/reconnecting after a source exists shows disconnected, not unavailable. */
  connectingOrReconnecting: boolean;
  lastFrameAtMs: number | null;
  nowMs: number;
}): FreshnessState {
  if (input.removed || !input.hasSource) return 'unavailable';
  if (!input.viewerConnected || !input.simulatorConnected) return 'disconnected';
  if (input.connectingOrReconnecting || input.lastFrameAtMs === null) return 'disconnected';
  return getFreshnessState({
    receivedAt: input.lastFrameAtMs,
    available: true,
    connected: true,
    nowMs: input.nowMs,
    thresholds: VIDEO_THRESHOLDS,
  });
}

export function getWarningFreshness(input: {
  droneFreshness: FreshnessState;
  removed?: boolean;
}): FreshnessState {
  if (input.removed) return 'unavailable';
  return input.droneFreshness;
}

export function isLowBattery(percent: number | null | undefined): boolean {
  return typeof percent === 'number' && Number.isFinite(percent) && percent <= BATTERY_THRESHOLDS.LOW_WARNING_PERCENT;
}

export type LocationDisplayState = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable' | 'left';

export type LocationStatus = 'unknown' | 'available' | 'unavailable';

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface IncidentLocationEventData {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

export interface ParticipantLocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
  /** Original timestamp from the device GPS reading (ms). */
  clientTimestamp: number;
  /** Server-estimated timestamp of when this GPS reading was actually captured (ms). */
  readingServerTime: number;
  /** Server timestamp when this update was received (ms). */
  receivedAt: number;
}

export interface LocationUpdatePayload {
  latitude: number;
  longitude: number;
  accuracy?: number;
  /** Original timestamp of the GPS reading on the sender's device (ms). */
  clientTimestamp: number;
  /** How old the GPS reading already was when the sender transmitted it (ms). */
  readingAgeMs: number;
}

export interface LocationUnavailablePayload {
  reason: 'denied' | 'error' | 'unsupported';
}

export interface TimeSyncResponse {
  serverTime: number;
}

export interface ClockSyncState {
  offsetMs: number;
  bestRttMs: number;
  samples: number;
}

export interface ClockSyncSample {
  sentMs: number;
  receivedMs: number;
  serverTimeMs: number;
}

export function createClockSyncState(): ClockSyncState {
  return { offsetMs: 0, bestRttMs: Infinity, samples: 0 };
}

/**
 * NTP-style clock offset update from a dedicated ping/ack.
 * Keeps the sample with the shortest round-trip time so network delay does not skew the offset.
 */
export function updateClockSync(current: ClockSyncState, sample: ClockSyncSample): ClockSyncState {
  const rttMs = Math.max(0, sample.receivedMs - sample.sentMs);
  const offsetMs = sample.serverTimeMs - (sample.sentMs + sample.receivedMs) / 2;
  if (current.samples === 0 || rttMs < current.bestRttMs) {
    return { offsetMs, bestRttMs: rttMs, samples: current.samples + 1 };
  }
  return { ...current, samples: current.samples + 1 };
}

export function estimateServerNow(localNowMs: number, sync: ClockSyncState): number {
  return localNowMs + sync.offsetMs;
}

export interface LocationStateInput {
  status: 'connected' | 'offline' | 'left';
  locationStatus?: LocationStatus;
  location?: ParticipantLocation | null;
}

export function getLocationAgeMs(location: ParticipantLocation, estimatedServerNowMs: number): number {
  return Math.max(0, estimatedServerNowMs - location.readingServerTime);
}

/**
 * Shared freshness rule across UI and tests.
 * Guarantees an old position or a dropped connection (participant or viewer) is never shown as live.
 */
export function getLocationState(
  participant: LocationStateInput,
  estimatedServerNowMs: number,
  viewerConnected: boolean,
): LocationDisplayState {
  if (participant.status === 'left') return 'left';
  if (!viewerConnected) {
    return participant.location ? 'disconnected' : 'unavailable';
  }
  if (participant.status === 'offline') {
    return 'disconnected';
  }
  if (!participant.location || participant.locationStatus === 'unavailable') return 'unavailable';

  return getFreshnessState({
    receivedAt: participant.location.readingServerTime,
    available: true,
    connected: true,
    nowMs: estimatedServerNowMs,
    thresholds: LOCATION_THRESHOLDS,
  });
}

export function formatLocationAge(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return remSeconds > 0 ? `${minutes}m ${remSeconds}s ago` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

/** Haversine distance in meters between two WGS84 coordinates. */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function movedMeaningfully(
  prev: LatLng | null | undefined,
  next: LatLng,
  thresholdMeters = LOCATION_THRESHOLDS.MEANINGFUL_MOVE_METERS,
): boolean {
  if (!prev) return true;
  return distanceMeters(prev, next) >= thresholdMeters;
}
