import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { INCIDENT_EVENTS, MESSAGE_LIMITS, getFreshnessState, getLocationState, topic } from '@cockpit/protocol';
import type {
  CreateIncidentResponse,
  IncidentAnnotation,
  IncidentInfo,
  IncidentMessage,
  IncidentTelemetryMessage,
  JoinIncidentResponse,
  TimeSyncResponse,
} from '@cockpit/protocol';
import { createApp } from '../src/app';

const SIM_SECRET = 'sim-secret';
let app: ReturnType<typeof createApp>;
let baseUrl = '';

beforeAll(async () => {
  app = createApp({
    simSharedSecret: SIM_SECRET,
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4'],
  });
  await new Promise<void>((r) => app.httpServer.listen(0, r));
  const addr = app.httpServer.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => {
  app.io.close();
  app.httpServer.close();
});

function connect(auth: Record<string, unknown>, ns = '/incident'): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(`${baseUrl}${ns}`, { auth, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}

function waitForEvent<T>(socket: Socket, event: string, predicate?: (val: T) => boolean): Promise<T> {
  return new Promise((resolve) => {
    const handler = (val: T) => {
      if (!predicate || predicate(val)) {
        socket.off(event, handler);
        resolve(val);
      }
    };
    socket.on(event, handler);
  });
}

describe('incidents', () => {
  it('uses separate secrets and rejects shareToken as ownerToken', async () => {
    const createRes = await request(app.app).post('/api/incidents');
    expect(createRes.status).toBe(201);
    const created = createRes.body as CreateIncidentResponse;

    expect(created.shareToken.length).toBeGreaterThanOrEqual(32);
    expect(created.ownerToken.length).toBeGreaterThanOrEqual(32);
    expect(created.shareToken).not.toBe(created.ownerToken);

    const getRes = await request(app.app).get(`/api/incidents/${created.shareToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.ownerToken).toBeUndefined();
    expect(getRes.body.incident.ownerToken).toBeUndefined();

    const badEnd = await request(app.app)
      .post(`/api/incidents/${created.shareToken}/end`)
      .set('authorization', `Bearer ${created.shareToken}`);
    expect(badEnd.status).toBe(403);
  });

  it('prevents duplicate participants on double-click/refresh and validates names', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;

    const emptyName = await request(app.app)
      .post(`/api/incidents/${created.shareToken}/join`)
      .send({ name: '   ', clientKey: 'client-1' });
    expect(emptyName.status).toBe(400);

    const first = await request(app.app)
      .post(`/api/incidents/${created.shareToken}/join`)
      .send({ name: 'Alice', clientKey: 'client-1' });
    expect(first.status).toBe(201);
    const p1 = first.body as JoinIncidentResponse;

    const second = await request(app.app)
      .post(`/api/incidents/${created.shareToken}/join`)
      .send({ name: 'Alice', clientKey: 'client-1' });
    expect(second.status).toBe(200);
    const p2 = second.body as JoinIncidentResponse;

    expect(p2.participantId).toBe(p1.participantId);
    expect(p2.participantToken).toBe(p1.participantToken);
    expect(p2.incident.participants).toHaveLength(1);
    expect(p2.incident.events.map((e) => e.type)).toEqual(['created', 'joined']);
  });

  it('tracks connected, offline, reconnected, and left separately with monotonic event log', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const shareToken = created.shareToken;

    const aliceJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Alice', clientKey: 'alice-key' })
    ).body as JoinIncidentResponse;

    const bobJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Bob', clientKey: 'bob-key' })
    ).body as JoinIncidentResponse;

    const aliceSocket = await connect({ shareToken, participantToken: aliceJoin.participantToken });
    const bobSocket = await connect({ shareToken, participantToken: bobJoin.participantToken });

    // Bob disconnects without leaving -> offline
    const bobOffline = waitForEvent<IncidentInfo>(
      aliceSocket,
      INCIDENT_EVENTS.STATE,
      (s) => s.participants.find((p) => p.id === bobJoin.participantId)?.status === 'offline',
    );
    bobSocket.close();
    const afterDisconnect = await bobOffline;
    expect(afterDisconnect.participants.find((p) => p.id === bobJoin.participantId)?.status).toBe('offline');

    // Bob reconnects -> connected + reconnected event
    const bobReconnected = waitForEvent<IncidentInfo>(
      aliceSocket,
      INCIDENT_EVENTS.STATE,
      (s) => s.participants.find((p) => p.id === bobJoin.participantId)?.status === 'connected',
    );
    const bobSocket2 = await connect({ shareToken, participantToken: bobJoin.participantToken });
    await bobReconnected;

    // Bob explicitly leaves -> left (separate from offline), socket disconnected, cannot silently reconnect
    const bobLeft = waitForEvent<IncidentInfo>(
      aliceSocket,
      INCIDENT_EVENTS.STATE,
      (s) => s.participants.find((p) => p.id === bobJoin.participantId)?.status === 'left',
    );
    const bobDisconnected = new Promise<string>((r) => bobSocket2.once('disconnect', r));
    const leaveRes = await request(app.app)
      .post(`/api/incidents/${shareToken}/leave`)
      .set('authorization', `Bearer ${bobJoin.participantToken}`);
    expect(leaveRes.status).toBe(200);
    const afterLeave = await bobLeft;
    await bobDisconnected;

    expect(afterLeave.participants.find((p) => p.id === bobJoin.participantId)?.status).toBe('left');
    await expect(connect({ shareToken, participantToken: bobJoin.participantToken })).rejects.toThrow('left');

    // Verify append-only event sequence numbers and server timestamps
    const types = afterLeave.events.map((e) => e.type);
    expect(types).toEqual(['created', 'joined', 'joined', 'disconnected', 'reconnected', 'left']);
    const seqs = afterLeave.events.map((e) => e.seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
    for (const ev of afterLeave.events) {
      expect(typeof ev.timestamp).toBe('number');
      expect(ev.timestamp).toBeGreaterThan(0);
    }

    aliceSocket.close();
  });

  it('delivers telemetry while active and cuts off everything when the owner ends the incident', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken, ownerToken } = created;

    const aliceJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Alice', clientKey: 'alice-end' })
    ).body as JoinIncidentResponse;

    const aliceSocket = await connect({ shareToken, participantToken: aliceJoin.participantToken });
    const batteryTopic = topic('flytbase', 'drone-1', 'battery');
    const gotBattery = waitForEvent<IncidentTelemetryMessage>(
      aliceSocket,
      INCIDENT_EVENTS.TELEMETRY,
      (m) => m.topic === batteryTopic,
    );
    aliceSocket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: batteryTopic });
    sim.emit('publish', { topic: batteryTopic, payload: { percent: 88 } });
    const batteryMsg = await gotBattery;
    expect(batteryMsg.payload).toEqual({ percent: 88 });
    expect(typeof batteryMsg.receivedAt).toBe('number');

    const gotEnded = waitForEvent<{ shareToken: string }>(aliceSocket, INCIDENT_EVENTS.ENDED);
    const gotDisconnect = new Promise<string>((r) => aliceSocket.once('disconnect', r));

    const endRes = await request(app.app)
      .post(`/api/incidents/${shareToken}/end`)
      .set('authorization', `Bearer ${ownerToken}`);
    expect(endRes.status).toBe(200);
    expect(endRes.body.incident.status).toBe('ended');
    expect(endRes.body.incident.events.at(-1)?.type).toBe('ended');

    await gotEnded;
    await gotDisconnect;

    // Further HTTP and socket access are blocked
    expect((await request(app.app).get(`/api/incidents/${shareToken}`)).status).toBe(410);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${shareToken}/join`)
          .send({ name: 'Eve', clientKey: 'eve-key' })
      ).status,
    ).toBe(410);
    await expect(connect({ shareToken, participantToken: aliceJoin.participantToken })).rejects.toThrow('ended');

    sim.close();
  });

  it('supports time sync, saves location coordinates, prevents re-sent reading from resetting age, and handles unavailable', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;

    const aliceJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Alice', clientKey: 'alice-loc' })
    ).body as JoinIncidentResponse;

    const socket = await connect({ shareToken, participantToken: aliceJoin.participantToken });

    // Dedicated time sync ping returns serverTime
    const syncRes = await new Promise<TimeSyncResponse>((r) => socket.emit(INCIDENT_EVENTS.TIME_SYNC, r));
    expect(typeof syncRes.serverTime).toBe('number');
    expect(syncRes.serverTime).toBeGreaterThan(0);

    // Reject invalid coordinates
    const badLoc = await new Promise<{ ok: boolean; error?: string }>((r) =>
      socket.emit(
        INCIDENT_EVENTS.LOCATION,
        { latitude: 999, longitude: 0, clientTimestamp: Date.now(), readingAgeMs: 0 },
        r,
      ),
    );
    expect(badLoc.ok).toBe(false);
    expect(badLoc.error).toBe('invalid_location');

    // First valid reading logs location_updated with coordinates
    const t1 = Date.now() - 2_000;
    const firstState = waitForEvent<IncidentInfo>(
      socket,
      INCIDENT_EVENTS.STATE,
      (s) => s.participants.find((p) => p.id === aliceJoin.participantId)?.location !== null,
    );
    socket.emit(INCIDENT_EVENTS.LOCATION, {
      latitude: 18.5204,
      longitude: 73.8567,
      accuracy: 4,
      clientTimestamp: t1,
      readingAgeMs: 2_000,
    });
    const afterFirst = await firstState;
    const pAfterFirst = afterFirst.participants.find((p) => p.id === aliceJoin.participantId)!;
    const initialReadingServerTime = pAfterFirst.location!.readingServerTime;
    expect(afterFirst.serverTime - initialReadingServerTime).toBeGreaterThanOrEqual(1_900);
    const firstLocEvent = afterFirst.events.find((e) => e.type === 'location_updated');
    expect(firstLocEvent?.location).toEqual({ latitude: 18.5204, longitude: 73.8567, accuracy: 4 });

    // Re-sending the EXACT same GPS reading must NOT reset readingServerTime
    const resendAck = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(
        INCIDENT_EVENTS.LOCATION,
        {
          latitude: 18.5204,
          longitude: 73.8567,
          accuracy: 4,
          clientTimestamp: t1,
          readingAgeMs: 2_500,
        },
        r,
      ),
    );
    expect(resendAck.ok).toBe(true);
    const afterResend = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    expect(
      afterResend.participants.find((p) => p.id === aliceJoin.participantId)!.location!.readingServerTime,
    ).toBe(initialReadingServerTime);

    // Fresh reading at the SAME coordinates (standing still) DOES update readingServerTime and stays live
    const t2 = t1 + 3_000;
    const freshAck = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(
        INCIDENT_EVENTS.LOCATION,
        {
          latitude: 18.5204,
          longitude: 73.8567,
          accuracy: 4,
          clientTimestamp: t2,
          readingAgeMs: 0,
        },
        r,
      ),
    );
    expect(freshAck.ok).toBe(true);
    const afterFresh = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    const pAfterFresh = afterFresh.participants.find((p) => p.id === aliceJoin.participantId)!;
    expect(pAfterFresh.location!.readingServerTime).toBeGreaterThan(initialReadingServerTime);
    expect(getLocationState(pAfterFresh, afterFresh.serverTime, true)).toBe('live');
    // Moving 0m should NOT spam another location_updated event
    expect(afterFresh.events.filter((e) => e.type === 'location_updated')).toHaveLength(1);

    // Meaningful move (>= 5m) DOES log another location_updated event with new coordinates
    const moveAck = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(
        INCIDENT_EVENTS.LOCATION,
        {
          latitude: 18.5206,
          longitude: 73.8567,
          clientTimestamp: t2 + 1_000,
          readingAgeMs: 0,
        },
        r,
      ),
    );
    expect(moveAck.ok).toBe(true);
    const afterMove = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    expect(afterMove.events.filter((e) => e.type === 'location_updated')).toHaveLength(2);

    // Permission denied marks participant unavailable and appends location_unavailable
    const unavailAck = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(INCIDENT_EVENTS.LOCATION_UNAVAILABLE, { reason: 'denied' }, r),
    );
    expect(unavailAck.ok).toBe(true);
    const afterDenied = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    const pDenied = afterDenied.participants.find((p) => p.id === aliceJoin.participantId)!;
    expect(pDenied.locationStatus).toBe('unavailable');
    expect(getLocationState(pDenied, afterDenied.serverTime, true)).toBe('unavailable');
    expect(afterDenied.events.some((e) => e.type === 'location_unavailable' && e.reason === 'denied')).toBe(true);

    socket.close();
  });

  it('disambiguates duplicate participant names across participants and event log', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;

    const a1 = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Sam', clientKey: 'sam-1' })
    ).body as JoinIncidentResponse;
    const a2 = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Sam', clientKey: 'sam-2' })
    ).body as JoinIncidentResponse;
    const a3 = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'sam', clientKey: 'sam-3' })
    ).body as JoinIncidentResponse;

    expect(a3.incident.participants.map((p) => p.name)).toEqual(['Sam', 'Sam (2)', 'sam (3)']);
    const joinedNames = a3.incident.events.filter((e) => e.type === 'joined').map((e) => e.participantName);
    expect(joinedNames).toEqual(['Sam', 'Sam (2)', 'sam (3)']);
    expect(a1.participantId).not.toBe(a2.participantId);
  });

  it('keeps location live while one tab sends and marks unavailable (never live) when only the denied tab remains', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;

    const joined = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Jordan', clientKey: 'jordan-key' })
    ).body as JoinIncidentResponse;

    const sendingTab = await connect({ shareToken, participantToken: joined.participantToken });
    const deniedTab = await connect({ shareToken, participantToken: joined.participantToken });

    // Tab A sends a live location
    const t0 = Date.now();
    await new Promise<{ ok: boolean }>((r) =>
      sendingTab.emit(
        INCIDENT_EVENTS.LOCATION,
        { latitude: 18.5204, longitude: 73.8567, clientTimestamp: t0, readingAgeMs: 0 },
        r,
      ),
    );

    // Tab B reports permission denied -> must NOT override Tab A
    await new Promise<{ ok: boolean }>((r) =>
      deniedTab.emit(INCIDENT_EVENTS.LOCATION_UNAVAILABLE, { reason: 'denied' }, r),
    );

    const whileBothOpen = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    const pBoth = whileBothOpen.participants.find((p) => p.id === joined.participantId)!;
    expect(pBoth.locationStatus).toBe('available');
    expect(getLocationState(pBoth, whileBothOpen.serverTime, true)).toBe('live');
    const savedReadingTime = pBoth.location!.readingServerTime;

    // Now Tab A (sending) closes, leaving only Tab B (denied)
    const turnedUnavailable = waitForEvent<IncidentInfo>(
      deniedTab,
      INCIDENT_EVENTS.STATE,
      (s) => s.participants.find((p) => p.id === joined.participantId)?.locationStatus === 'unavailable',
    );
    sendingTab.close();
    const afterClose = await turnedUnavailable;
    const pAfter = afterClose.participants.find((p) => p.id === joined.participantId)!;

    expect(pAfter.status).toBe('connected');
    expect(pAfter.locationStatus).toBe('unavailable');
    expect(pAfter.location!.readingServerTime).toBe(savedReadingTime);
    expect(getLocationState(pAfter, afterClose.serverTime, true)).toBe('unavailable');
    expect(getLocationState(pAfter, afterClose.serverTime, true)).not.toBe('live');

    deniedTab.close();
  });

  it('preserves first receivedAt on replay, logs drone/simulator activity, and supports drone-power-loss fault', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;

    const joined = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Morgan', clientKey: 'morgan-key' })
    ).body as JoinIncidentResponse;
    const viewer = await connect({ shareToken, participantToken: joined.participantToken });

    // Seed an old retained value from 15 seconds ago directly into RetainedStore
    const oldTopic = topic('flytbase', 'drone-old', 'global_position');
    const oldReceivedAt = Date.now() - 15_000;
    app.retained.set(oldTopic, { position: { latitude: 18.5, longitude: 73.8, height: 10, elevation: 0, gps_satellites: 12 } }, oldReceivedAt);
    const replayed = waitForEvent<IncidentTelemetryMessage>(
      viewer,
      INCIDENT_EVENTS.TELEMETRY,
      (m) => m.topic === oldTopic,
    );
    viewer.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: oldTopic });
    const replayedMsg = await replayed;
    expect(replayedMsg.receivedAt).toBe(oldReceivedAt);
    expect(
      getFreshnessState({ receivedAt: replayedMsg.receivedAt, available: true, connected: true, nowMs: Date.now() }),
    ).toBe('stale');

    // Publish initial drone telemetry & flight status transition + alert + meaningful move
    const posTopic = topic('flytbase', 'drone-1', 'global_position');
    const statusTopic = topic('flytbase', 'drone-1', 'flight_status');
    const alertTopic = topic('flytbase', 'drone-1', 'alerts');
    const otherPosTopic = topic('flytbase', 'drone-2', 'global_position');

    sim.emit('publish', {
      topic: posTopic,
      payload: {
        position: { latitude: 18.5204, longitude: 73.8567, height: 0, elevation: 0, gps_satellites: 15 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.5204, longitude: 73.8567, distance: 0 },
        timestamp: Date.now(),
      },
    });
    sim.emit('publish', { topic: statusTopic, payload: { flight_status: 'standby', mode: 'auto', in_air: false, armed: false } });
    sim.emit('publish', { topic: statusTopic, payload: { flight_status: 'taking_off', mode: 'auto', in_air: true, armed: true } });
    sim.emit('publish', {
      topic: alertTopic,
      payload: { level: 'warning', code: 'WIND', message: 'High wind', timestamp: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 80));

    // Apply drone-power-loss fault for drone-1 only
    await request(app.app).post('/api/control/fault').send({ kind: 'drone-power-loss', deviceId: 'drone-1' });
    expect(app.faults.isDronePoweredOff('drone-1')).toBe(true);
    expect(app.faults.isDronePoweredOff('drone-2')).toBe(false);

    const beforeLoss = app.retained.getEntry(posTopic)!.receivedAt;
    viewer.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: posTopic });
    viewer.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: otherPosTopic });

    // Attempt to publish for drone-1 (must be silently dropped) and drone-2 (must still flow)
    const gotOther = waitForEvent<IncidentTelemetryMessage>(
      viewer,
      INCIDENT_EVENTS.TELEMETRY,
      (m) => m.topic === otherPosTopic,
    );
    sim.emit('publish', {
      topic: posTopic,
      payload: {
        position: { latitude: 18.53, longitude: 73.86, height: 30, elevation: 0, gps_satellites: 15 },
        speed: { horizontal: 10, vertical: 0 },
        home_position: { latitude: 18.5204, longitude: 73.8567, distance: 1000 },
        timestamp: Date.now(),
      },
    });
    sim.emit('publish', {
      topic: otherPosTopic,
      payload: {
        position: { latitude: 18.521, longitude: 73.857, height: 15, elevation: 0, gps_satellites: 16 },
        speed: { horizontal: 5, vertical: 0 },
        home_position: { latitude: 18.521, longitude: 73.857, distance: 0 },
        timestamp: Date.now(),
      },
    });
    await gotOther;

    // drone-1's retained receivedAt must NOT have been updated
    expect(app.retained.getEntry(posTopic)!.receivedAt).toBe(beforeLoss);

    await request(app.app).delete('/api/control/fault');
    expect(app.faults.isDronePoweredOff('drone-1')).toBe(false);

    // Check event log contains drone_position, drone_status, drone_alert
    const info = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    expect(info.simulatorConnected).toBe(true);
    expect(info.events.some((e) => e.type === 'drone_position' && e.deviceId === 'drone-1')).toBe(true);
    expect(info.events.some((e) => e.type === 'drone_status' && e.deviceId === 'drone-1')).toBe(true);
    expect(info.events.some((e) => e.type === 'drone_alert' && e.deviceId === 'drone-1')).toBe(true);

    // Simulator disconnect updates simulatorConnected immediately and logs simulator_status
    const simOff = waitForEvent<IncidentInfo>(viewer, INCIDENT_EVENTS.STATE, (s) => s.simulatorConnected === false);
    sim.close();
    const afterSimOff = await simOff;
    expect(afterSimOff.simulatorConnected).toBe(false);
    expect(afterSimOff.events.some((e) => e.type === 'simulator_status' && e.reason === 'disconnected')).toBe(true);

    viewer.close();
  });

  it('versions and preserves map annotations (pins & areas) when moved or removed', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;
    const aliceJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Alice', clientKey: 'ann-alice' })
    ).body as JoinIncidentResponse;
    const alice = await connect({ shareToken, participantToken: aliceJoin.participantToken });

    // Place a pin (v1)
    const addPin = await new Promise<{ ok: boolean; annotation?: IncidentAnnotation }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.ANNOTATION_UPSERT,
        { kind: 'pin', label: 'Landing pad', points: [{ latitude: 18.52, longitude: 73.85 }] },
        r,
      ),
    );
    expect(addPin.ok).toBe(true);
    const pinId = addPin.annotation!.id;
    expect(addPin.annotation!.version).toBe(1);

    // Move the pin (v2) — active list must only have v2, history must keep v1 & v2
    const movePin = await new Promise<{ ok: boolean; annotation?: IncidentAnnotation }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.ANNOTATION_UPSERT,
        { id: pinId, points: [{ latitude: 18.525, longitude: 73.855 }] },
        r,
      ),
    );
    expect(movePin.ok).toBe(true);
    expect(movePin.annotation!.version).toBe(2);

    // Draw an area (v1)
    const addArea = await new Promise<{ ok: boolean; annotation?: IncidentAnnotation }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.ANNOTATION_UPSERT,
        {
          kind: 'area',
          label: 'Search zone',
          points: [
            { latitude: 18.52, longitude: 73.85 },
            { latitude: 18.521, longitude: 73.85 },
            { latitude: 18.521, longitude: 73.851 },
          ],
        },
        r,
      ),
    );
    expect(addArea.ok).toBe(true);

    // Remove the pin (v3, removed: true)
    const removePin = await new Promise<{ ok: boolean }>((r) =>
      alice.emit(INCIDENT_EVENTS.ANNOTATION_REMOVE, { id: pinId }, r),
    );
    expect(removePin.ok).toBe(true);

    const info = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    expect(info.annotations.map((a) => a.id)).toEqual([addArea.annotation!.id]);
    expect(info.annotationHistory.filter((a) => a.id === pinId).map((a) => [a.version, a.removed])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(info.events.some((e) => e.type === 'annotation_added')).toBe(true);
    expect(info.events.some((e) => e.type === 'annotation_moved')).toBe(true);
    expect(info.events.some((e) => e.type === 'annotation_removed')).toBe(true);

    alice.close();
  });

  it('handles messages, oversized photos without disconnect, dedupe, receipts, late joiners, and strict privacy', async () => {
    const created = (await request(app.app).post('/api/incidents')).body as CreateIncidentResponse;
    const { shareToken } = created;

    const aliceJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Alice', clientKey: 'msg-alice' })
    ).body as JoinIncidentResponse;
    const bobJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Bob', clientKey: 'msg-bob' })
    ).body as JoinIncidentResponse;
    const carolJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Carol', clientKey: 'msg-carol' })
    ).body as JoinIncidentResponse;

    const alice = await connect({ shareToken, participantToken: aliceJoin.participantToken });
    const bob = await connect({ shareToken, participantToken: bobJoin.participantToken });
    const carol = await connect({ shareToken, participantToken: carolJoin.participantToken });

    // Oversized photo returns error WITHOUT dropping the socket
    const bigPhoto = `data:image/jpeg;base64,${'A'.repeat(MESSAGE_LIMITS.MAX_PHOTO_DATA_URL_BYTES + 1024)}`;
    const bigRes = await new Promise<{ ok: boolean; error?: string }>((r) =>
      alice.emit(INCIDENT_EVENTS.MESSAGE_SEND, { clientMessageId: 'big-1', text: 'huge', photoDataUrl: bigPhoto }, r),
    );
    expect(bigRes.ok).toBe(false);
    expect(bigRes.error).toBe('photo_too_large');
    expect(alice.connected).toBe(true);

    // Broadcast message + retry with SAME clientMessageId (no duplicate)
    const bobGotBroadcast = waitForEvent<IncidentMessage>(bob, INCIDENT_EVENTS.MESSAGE_NEW, (m) => m.text === 'All hands');
    const send1 = await new Promise<{ ok: boolean; message?: IncidentMessage }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.MESSAGE_SEND,
        { clientMessageId: 'retry-id-1', text: 'All hands', photoDataUrl: 'data:image/jpeg;base64,/9j/4AAQ' },
        r,
      ),
    );
    expect(send1.ok).toBe(true);
    const bMsg = await bobGotBroadcast;
    expect(bMsg.photoDataUrl).toBe('data:image/jpeg;base64,/9j/4AAQ');

    const retry1 = await new Promise<{ ok: boolean; message?: IncidentMessage }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.MESSAGE_SEND,
        { clientMessageId: 'retry-id-1', text: 'All hands', photoDataUrl: 'data:image/jpeg;base64,/9j/4AAQ' },
        r,
      ),
    );
    expect(retry1.ok).toBe(true);
    expect(retry1.message!.id).toBe(send1.message!.id);

    // Delivery receipt: sent -> delivered -> seen
    const aliceGotDelivered = waitForEvent<IncidentMessage>(
      alice,
      INCIDENT_EVENTS.MESSAGE_RECEIPT,
      (m) => m.id === bMsg.id && m.receipts[bobJoin.participantId] === 'delivered',
    );
    bob.emit(INCIDENT_EVENTS.MESSAGE_DELIVERED, { messageId: bMsg.id });
    await aliceGotDelivered;

    const aliceGotSeen = waitForEvent<IncidentMessage>(
      alice,
      INCIDENT_EVENTS.MESSAGE_RECEIPT,
      (m) => m.id === bMsg.id && m.receipts[bobJoin.participantId] === 'seen',
    );
    bob.emit(INCIDENT_EVENTS.MESSAGE_SEEN, { messageId: bMsg.id });
    await aliceGotSeen;

    // Private message from Alice to Bob: Carol MUST NOT receive it anywhere
    let carolLeaked = false;
    carol.on(INCIDENT_EVENTS.MESSAGE_NEW, (m: IncidentMessage) => {
      if (m.text === 'Top secret') carolLeaked = true;
    });
    const bobGotPrivate = waitForEvent<IncidentMessage>(bob, INCIDENT_EVENTS.MESSAGE_NEW, (m) => m.text === 'Top secret');
    const privRes = await new Promise<{ ok: boolean; message?: IncidentMessage }>((r) =>
      alice.emit(
        INCIDENT_EVENTS.MESSAGE_SEND,
        {
          clientMessageId: 'priv-1',
          recipientIds: [bobJoin.participantId],
          text: 'Top secret',
        },
        r,
      ),
    );
    expect(privRes.ok).toBe(true);
    await bobGotPrivate;

    // Wait briefly and inspect Carol's latest state + public HTTP GET
    await new Promise((r) => setTimeout(r, 80));
    expect(carolLeaked).toBe(false);

    const carolState = app.incidents.snapshotForViewer(shareToken, carolJoin.participantId)!;
    expect(carolState.messages.some((m) => m.text === 'Top secret')).toBe(false);
    expect(carolState.events.some((e) => e.chatMessage?.text === 'Top secret')).toBe(false);

    const publicInfo = (await request(app.app).get(`/api/incidents/${shareToken}`)).body.incident as IncidentInfo;
    expect(publicInfo.messages.some((m) => m.text === 'All hands')).toBe(true);
    expect(publicInfo.messages.some((m) => m.text === 'Top secret')).toBe(false);
    expect(publicInfo.events.some((e) => e.chatMessage?.text === 'Top secret')).toBe(false);
    // No duplicate broadcast message from retry
    expect(publicInfo.messages.filter((m) => m.text === 'All hands')).toHaveLength(1);

    // Late joiner sees earlier broadcast message, NOT earlier private message
    const daveJoin = (
      await request(app.app)
        .post(`/api/incidents/${shareToken}/join`)
        .send({ name: 'Dave', clientKey: 'msg-dave' })
    ).body as JoinIncidentResponse;
    expect(daveJoin.incident.messages.some((m) => m.text === 'All hands')).toBe(true);
    expect(daveJoin.incident.messages.some((m) => m.text === 'Top secret')).toBe(false);

    alice.close();
    bob.close();
    carol.close();
  });
});
