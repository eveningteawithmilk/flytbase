import { describe, expect, it } from 'vitest';
import {
  BATTERY_THRESHOLDS,
  LOCATION_THRESHOLDS,
  VIDEO_THRESHOLDS,
  createClockSyncState,
  distanceMeters,
  estimateServerNow,
  formatLocationAge,
  getFreshnessState,
  getLocationAgeMs,
  getLocationState,
  getVideoFreshnessState,
  getWarningFreshness,
  isLowBattery,
  movedMeaningfully,
  updateClockSync,
} from '../src/location';

describe('location thresholds and states', () => {
  const baseServerNow = 1_700_000_000_000;

  const makeParticipant = (ageMs: number, status: 'connected' | 'offline' | 'left' = 'connected') => ({
    status,
    locationStatus: 'available' as const,
    location: {
      latitude: 18.5204,
      longitude: 73.8567,
      clientTimestamp: baseServerNow - ageMs,
      readingServerTime: baseServerNow - ageMs,
      receivedAt: baseServerNow - ageMs,
    },
  });

  it('reports live up to 5s, delayed between 5s and 10s, and stale after 10s', () => {
    expect(getLocationState(makeParticipant(0), baseServerNow, true)).toBe('live');
    expect(getLocationState(makeParticipant(LOCATION_THRESHOLDS.LIVE_MAX_AGE_MS), baseServerNow, true)).toBe('live');
    expect(getLocationState(makeParticipant(LOCATION_THRESHOLDS.LIVE_MAX_AGE_MS + 1), baseServerNow, true)).toBe('delayed');
    expect(getLocationState(makeParticipant(LOCATION_THRESHOLDS.DELAYED_MAX_AGE_MS), baseServerNow, true)).toBe('delayed');
    expect(getLocationState(makeParticipant(LOCATION_THRESHOLDS.DELAYED_MAX_AGE_MS + 1), baseServerNow, true)).toBe('stale');
  });

  it('marks everyone with a position as disconnected when the viewer loses connection', () => {
    expect(getLocationState(makeParticipant(500, 'connected'), baseServerNow, false)).toBe('disconnected');
    expect(getLocationState(makeParticipant(7_000, 'connected'), baseServerNow, false)).toBe('disconnected');
    expect(getLocationState(makeParticipant(20_000, 'connected'), baseServerNow, false)).toBe('disconnected');
  });

  it('never shows an offline or unavailable participant as live', () => {
    expect(getLocationState(makeParticipant(100, 'offline'), baseServerNow, true)).toBe('disconnected');
    expect(getLocationState(makeParticipant(100, 'left'), baseServerNow, true)).toBe('left');
    expect(
      getLocationState({ status: 'connected', locationStatus: 'unavailable', location: null }, baseServerNow, true),
    ).toBe('unavailable');
    expect(
      getLocationState({ status: 'connected', locationStatus: 'unknown', location: null }, baseServerNow, true),
    ).toBe('unavailable');
  });

  it('uses shortest-RTT ping samples for clock offset and ignores device clock skew', () => {
    // Server clock is 5 minutes (+300_000ms) ahead of the viewer's phone clock.
    const trueOffset = 300_000;
    let sync = createClockSyncState();

    // First sample has high RTT (400ms) and asymmetry.
    sync = updateClockSync(sync, { sentMs: 1_000, receivedMs: 1_400, serverTimeMs: 1_000 + trueOffset + 350 });
    // Second sample has much shorter RTT (20ms) — should replace the offset.
    sync = updateClockSync(sync, { sentMs: 2_000, receivedMs: 2_020, serverTimeMs: 2_010 + trueOffset });
    // Third sample has worse RTT (300ms) — must NOT replace the better offset.
    sync = updateClockSync(sync, { sentMs: 3_000, receivedMs: 3_300, serverTimeMs: 3_000 + trueOffset + 290 });

    expect(sync.bestRttMs).toBe(20);
    expect(sync.offsetMs).toBe(trueOffset);
    expect(sync.samples).toBe(3);

    const localNow = 10_000;
    const estServerNow = estimateServerNow(localNow, sync);
    const p = {
      status: 'connected' as const,
      locationStatus: 'available' as const,
      location: {
        latitude: 18.5204,
        longitude: 73.8567,
        clientTimestamp: estServerNow - 2_000,
        readingServerTime: estServerNow - 2_000,
        receivedAt: estServerNow - 2_000,
      },
    };
    expect(getLocationAgeMs(p.location, estServerNow)).toBe(2_000);
    expect(getLocationState(p, estServerNow, true)).toBe('live');
  });

  it('shows a broadcast arriving 8 seconds late as delayed, not live', () => {
    // Viewer already synced accurately with a short-RTT ping (offset = 0).
    let sync = createClockSyncState();
    sync = updateClockSync(sync, { sentMs: 1_000, receivedMs: 1_020, serverTimeMs: 1_010 });
    expect(sync.offsetMs).toBe(0);

    // Server captured the reading at t = 100_000, but the broadcast arrives 8 seconds late at t = 108_000.
    // Because we do NOT recalculate clockSync from the delayed broadcast, age is honestly 8_000ms -> delayed.
    const readingCapturedAt = 100_000;
    const broadcastArrivedLocalAt = 108_000;
    const estimatedServerNow = estimateServerNow(broadcastArrivedLocalAt, sync);
    const p = {
      status: 'connected' as const,
      locationStatus: 'available' as const,
      location: {
        latitude: 18.5204,
        longitude: 73.8567,
        clientTimestamp: readingCapturedAt,
        readingServerTime: readingCapturedAt,
        receivedAt: readingCapturedAt,
      },
    };
    expect(getLocationAgeMs(p.location, estimatedServerNow)).toBe(8_000);
    expect(getLocationState(p, estimatedServerNow, true)).toBe('delayed');
  });

  it('computes distance and meaningful move threshold', () => {
    const a = { latitude: 18.5204, longitude: 73.8567 };
    const tiny = { latitude: 18.52041, longitude: 73.8567 }; // ~1.1m
    const big = { latitude: 18.5205, longitude: 73.8567 }; // ~11.1m
    expect(distanceMeters(a, tiny)).toBeLessThan(LOCATION_THRESHOLDS.MEANINGFUL_MOVE_METERS);
    expect(movedMeaningfully(a, tiny)).toBe(false);
    expect(distanceMeters(a, big)).toBeGreaterThan(LOCATION_THRESHOLDS.MEANINGFUL_MOVE_METERS);
    expect(movedMeaningfully(a, big)).toBe(true);
    expect(movedMeaningfully(null, a)).toBe(true);
    expect(formatLocationAge(7_200)).toBe('7s ago');
    expect(formatLocationAge(65_000)).toBe('1m 5s ago');
  });

  it('uses tighter video thresholds (2s live, 5s delayed) and disconnected while reconnecting', () => {
    const now = 50_000;
    expect(
      getVideoFreshnessState({
        hasSource: false,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: false,
        lastFrameAtMs: null,
        nowMs: now,
      }),
    ).toBe('unavailable');

    expect(
      getVideoFreshnessState({
        hasSource: true,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: true,
        lastFrameAtMs: null,
        nowMs: now,
      }),
    ).toBe('disconnected');

    expect(
      getVideoFreshnessState({
        hasSource: true,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: false,
        lastFrameAtMs: now - VIDEO_THRESHOLDS.LIVE_MAX_AGE_MS,
        nowMs: now,
      }),
    ).toBe('live');

    expect(
      getVideoFreshnessState({
        hasSource: true,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: false,
        lastFrameAtMs: now - (VIDEO_THRESHOLDS.LIVE_MAX_AGE_MS + 1),
        nowMs: now,
      }),
    ).toBe('delayed');

    expect(
      getVideoFreshnessState({
        hasSource: true,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: false,
        lastFrameAtMs: now - (VIDEO_THRESHOLDS.DELAYED_MAX_AGE_MS + 1),
        nowMs: now,
      }),
    ).toBe('stale');

    expect(
      getVideoFreshnessState({
        hasSource: true,
        removed: true,
        viewerConnected: true,
        simulatorConnected: true,
        connectingOrReconnecting: false,
        lastFrameAtMs: now,
        nowMs: now,
      }),
    ).toBe('unavailable');
  });

  it('follows drone connection for warnings, checks simulator/removed state, and flags early low battery', () => {
    const now = 100_000;
    expect(getFreshnessState({ receivedAt: now, available: true, connected: false, nowMs: now })).toBe('disconnected');
    expect(getFreshnessState({ receivedAt: now, available: false, connected: true, nowMs: now })).toBe('unavailable');

    expect(getWarningFreshness({ droneFreshness: 'live' })).toBe('live');
    expect(getWarningFreshness({ droneFreshness: 'delayed' })).toBe('delayed');
    expect(getWarningFreshness({ droneFreshness: 'disconnected' })).toBe('disconnected');
    expect(getWarningFreshness({ droneFreshness: 'live', removed: true })).toBe('unavailable');

    expect(isLowBattery(BATTERY_THRESHOLDS.LOW_WARNING_PERCENT + 1)).toBe(false);
    expect(isLowBattery(BATTERY_THRESHOLDS.LOW_WARNING_PERCENT)).toBe(true);
    expect(isLowBattery(20)).toBe(true);
    expect(isLowBattery(undefined)).toBe(false);
  });
});
