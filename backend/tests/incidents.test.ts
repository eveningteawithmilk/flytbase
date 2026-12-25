import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { INCIDENT_EVENTS, getLocationState, topic } from '@cockpit/protocol';
import type { CreateIncidentResponse, IncidentInfo, JoinIncidentResponse, TimeSyncResponse } from '@cockpit/protocol';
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
    const gotBattery = waitForEvent<{ percent: number }>(aliceSocket, batteryTopic);
    aliceSocket.emit(INCIDENT_EVENTS.SUBSCRIBE, { topic: batteryTopic });
    sim.emit('publish', { topic: batteryTopic, payload: { percent: 88 } });
    expect(await gotBattery).toEqual({ percent: 88 });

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
});
