import { expect, test, type TestInfo } from '@playwright/test';
import { clearAllFaults, getHealth, getPublicIncident, injectFault } from '../helpers/control-api';
import {
  findVisibleLiveBadges,
  joinIncident,
  readDroneMarkers,
  readEventLogText,
  readMapAnnotations,
  readParticipantNames,
  readVisibleMessages,
  saveFailureEvidence,
  startIncident,
} from '../helpers/incident';

/**
 * Time limits derived from the Product Requirements PDF (§8.1) and the live freshness thresholds:
 * - LIVE_WINDOW_MS: up to 5s is considered live
 * - STALE_WINDOW_MS: >10s without updates must become stale (or delayed after 5s)
 * - RECOVERY_WINDOW_MS: time allowed for socket/video/telemetry to reconnect after a fault clears
 */
const STALE_TIMEOUT_MS = 18_000;
const RECOVERY_TIMEOUT_MS = 25_000;
const SYNC_TIMEOUT_MS = 12_000;

async function attachReproOnFail(
  testInfo: TestInfo,
  page: import('@playwright/test').Page | null,
  slug: string,
  steps: string[],
  err: unknown,
): Promise<never> {
  if (page && !page.isClosed()) {
    const { reproPath } = await saveFailureEvidence(
      page,
      slug,
      steps,
      err instanceof Error ? err.message : String(err),
    );
    await testInfo.attach('repro', { path: reproPath, contentType: 'text/markdown' });
  }
  throw err;
}

test.beforeEach(async () => {
  await clearAllFaults();
  const health = await getHealth();
  expect(health.simulator, 'Simulator must be connected before running tests').toBe('connected');
});

test.afterEach(async () => {
  await clearAllFaults();
});

test('1. Two people join and each appears exactly once', async ({ browser }, testInfo) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const steps = [
    'Open the cockpit and click Start incident.',
    'Open the share link in browser A, type "Alice", and quickly double-click Join.',
    'Open the share link in browser B, type "Bob", and click Join.',
    'Confirm both Alice and Bob see exactly one entry for Alice and one for Bob in the participant list.',
  ];

  try {
    const { shareUrl } = await startIncident(pageA);
    await joinIncident(pageA, shareUrl, { name: 'Alice', fakeLat: 18.5204, fakeLng: 73.8567, doubleClick: true });
    await joinIncident(pageB, shareUrl, { name: 'Bob', fakeLat: 18.5210, fakeLng: 73.8575 });

    await expect
      .poll(async () => (await readParticipantNames(pageA)).sort(), { timeout: SYNC_TIMEOUT_MS })
      .toEqual(['Alice', 'Bob']);

    await expect
      .poll(async () => (await readParticipantNames(pageB)).sort(), { timeout: SYNC_TIMEOUT_MS })
      .toEqual(['Alice', 'Bob']);
  } catch (err) {
    await attachReproOnFail(testInfo, pageA, '1-two-people-join', steps, err);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('2. Cut power to Drone 1: it stops showing live, Drone 2 stays live, then recovers', async ({ browser }, testInfo) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const steps = [
    'Start an incident and join as "Alice".',
    'Confirm both Drone 1 and Drone 2 show "live" BEFORE injecting any fault.',
    'Inject drone-power-loss fault on drone-1 via POST /api/control/fault.',
    'Confirm Drone 1 stops showing "live" (and retains its last position with age), while Drone 2 stays "live".',
    'Clear faults via DELETE /api/control/fault and confirm Drone 1 recovers to "live" with no duplicate participants.',
  ];

  try {
    const { shareUrl } = await startIncident(page);
    await joinIncident(page, shareUrl, { name: 'Alice', fakeLat: 18.5204, fakeLng: 73.8567 });

    // 1) Pre-fault check: BOTH drones must be live first (so a blank page can never pass).
    let d1Before: { latitude: number; longitude: number } | undefined;
    await expect
      .poll(
        async () => {
          const drones = await readDroneMarkers(page);
          const d1 = drones.find((d) => d.droneId === 'drone-1');
          const d2 = drones.find((d) => d.droneId === 'drone-2');
          if (d1) d1Before = { latitude: d1.latitude, longitude: d1.longitude };
          return { d1: d1?.state ?? 'missing', d2: d2?.state ?? 'missing' };
        },
        { timeout: RECOVERY_TIMEOUT_MS, message: 'Drone 1 and Drone 2 must both be live before fault injection' },
      )
      .toEqual({ d1: 'live', d2: 'live' });

    // 2) Cut power to Drone 1 only.
    await injectFault({ kind: 'drone-power-loss', deviceId: 'drone-1' });

    await expect
      .poll(
        async () => {
          const drones = await readDroneMarkers(page);
          const d1 = drones.find((d) => d.droneId === 'drone-1');
          const d2 = drones.find((d) => d.droneId === 'drone-2');
          return {
            d1Present: Boolean(d1),
            d1NotLive: d1 ? d1.state !== 'live' : false,
            d1StaleOrDelayed: d1 ? d1.state === 'delayed' || d1.state === 'stale' || d1.state === 'disconnected' : false,
            d1PosKept: Boolean(d1 && d1Before && d1.latitude === d1Before.latitude && d1.longitude === d1Before.longitude),
            d1AgeGrowing: Boolean(d1 && d1.ageMs > 5_000),
            d2StillLive: d2?.state === 'live',
          };
        },
        { timeout: STALE_TIMEOUT_MS, message: 'Drone 1 must stop showing live while Drone 2 stays live' },
      )
      .toEqual({
        d1Present: true,
        d1NotLive: true,
        d1StaleOrDelayed: true,
        d1PosKept: true,
        d1AgeGrowing: true,
        d2StillLive: true,
      });

    // 3) Clear fault and verify recovery with no duplicate participants.
    await clearAllFaults();

    await expect
      .poll(
        async () => {
          const drones = await readDroneMarkers(page);
          const d1 = drones.find((d) => d.droneId === 'drone-1');
          const d2 = drones.find((d) => d.droneId === 'drone-2');
          return { d1: d1?.state ?? 'missing', d2: d2?.state ?? 'missing' };
        },
        { timeout: RECOVERY_TIMEOUT_MS, message: 'Drone 1 must recover to live after clearing fault' },
      )
      .toEqual({ d1: 'live', d2: 'live' });

    expect(await readParticipantNames(page)).toEqual(['Alice']);
  } catch (err) {
    await attachReproOnFail(testInfo, page, '2-drone-power-loss', steps, err);
  } finally {
    await ctx.close();
  }
});

test('3. Refuse socket connections: nothing may still say live, then recovers cleanly', async ({ browser }, testInfo) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const steps = [
    'Start an incident and join as "Alice".',
    'Confirm live badges are present (participant & drone) BEFORE injecting socket-refuse.',
    'Inject socket-refuse fault via POST /api/control/fault.',
    'Confirm ZERO visible badges on screen say "live" and no drone marker says "live".',
    'Clear faults and confirm the app recovers back to "live" with no duplicate participants.',
  ];

  try {
    const { shareUrl } = await startIncident(page);
    await joinIncident(page, shareUrl, { name: 'Alice', fakeLat: 18.5204, fakeLng: 73.8567 });

    // 1) Pre-fault check: data must actually show live first.
    await expect
      .poll(async () => (await findVisibleLiveBadges(page)).length, {
        timeout: RECOVERY_TIMEOUT_MS,
        message: 'Expected at least one live badge before injecting socket-refuse',
      })
      .toBeGreaterThan(0);

    await expect
      .poll(async () => (await readDroneMarkers(page)).some((d) => d.state === 'live'), {
        timeout: RECOVERY_TIMEOUT_MS,
        message: 'Expected at least one live drone marker before injecting socket-refuse',
      })
      .toBe(true);

    // 2) Inject socket-refuse (long enough to observe thoroughly, cleared explicitly afterwards).
    await injectFault({ kind: 'socket-refuse', seconds: 30 });

    await expect
      .poll(
        async () => {
          const liveBadges = await findVisibleLiveBadges(page);
          const liveDrones = (await readDroneMarkers(page)).filter((d) => d.state === 'live');
          return { liveBadgeCount: liveBadges.length, liveDroneCount: liveDrones.length };
        },
        { timeout: SYNC_TIMEOUT_MS, message: 'Nothing may still say live while sockets are refused' },
      )
      .toEqual({ liveBadgeCount: 0, liveDroneCount: 0 });

    // 3) Clear fault and verify recovery with no duplicate participants.
    await clearAllFaults();

    await expect
      .poll(
        async () => {
          const liveBadges = await findVisibleLiveBadges(page);
          const liveDrones = (await readDroneMarkers(page)).filter((d) => d.state === 'live');
          return liveBadges.length > 0 && liveDrones.length > 0;
        },
        { timeout: RECOVERY_TIMEOUT_MS, message: 'App must recover to live after clearing socket-refuse' },
      )
      .toBe(true);

    expect(await readParticipantNames(page)).toEqual(['Alice']);
  } catch (err) {
    await attachReproOnFail(testInfo, page, '3-socket-refuse', steps, err);
  } finally {
    await ctx.close();
  }
});

test('4. Private message is never visible to a third person (UI, event log, WebSocket frames, and API)', async ({ browser }, testInfo) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxC = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const pageC = await ctxC.newPage();

  const secretText = `PRIVATE-SECRET-${Date.now()}`;
  const carolWsFrames: string[] = [];

  pageC.on('websocket', (ws) => {
    ws.on('framereceived', (event) => {
      const payload = typeof event.payload === 'string' ? event.payload : event.payload.toString('utf8');
      carolWsFrames.push(payload);
    });
  });

  const steps = [
    'Start an incident and join as Alice, Bob, and Carol in 3 separate browsers.',
    'Record all WebSocket frames received by Carol.',
    'As Alice, select ONLY Bob as recipient and send a unique private message.',
    'Confirm Bob receives the message.',
    'Confirm Carol NEVER sees the message in her banner, message list, event log, raw WebSocket frames, or public GET /api/incidents/:token.',
  ];

  try {
    const { shareUrl, shareToken } = await startIncident(pageA);
    await joinIncident(pageA, shareUrl, { name: 'Alice', fakeLat: 18.5204, fakeLng: 73.8567 });
    await joinIncident(pageB, shareUrl, { name: 'Bob', fakeLat: 18.5210, fakeLng: 73.8575 });
    await joinIncident(pageC, shareUrl, { name: 'Carol', fakeLat: 18.5216, fakeLng: 73.8582 });

    // Wait until Alice sees Bob as a recipient option.
    const bobChip = pageA.locator('.incident-recipient-chips button', { hasText: 'Bob' });
    await expect(bobChip).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
    await bobChip.click();

    const msgInput = pageA.getByPlaceholder('Short message…');
    await msgInput.fill(secretText);
    await pageA.getByRole('button', { name: /^Send$/i }).click();

    // Bob must receive it (banner or message list).
    await expect
      .poll(async () => (await readVisibleMessages(pageB)).includes(secretText), {
        timeout: SYNC_TIMEOUT_MS,
        message: 'Bob must receive the private message from Alice',
      })
      .toBe(true);

    // Carol must NEVER see it on screen.
    expect(await readVisibleMessages(pageC)).not.toContain(secretText);
    expect(await readEventLogText(pageC)).not.toContain(secretText);
    const carolBanner = pageC.getByTestId('incoming-message-banner');
    if (await carolBanner.isVisible().catch(() => false)) {
      expect(await carolBanner.textContent()).not.toContain(secretText);
    }

    // Carol must NEVER have received the secret over her WebSocket connection.
    const leakedFrame = carolWsFrames.find((f) => f.includes(secretText));
    expect(leakedFrame, 'Private message leaked into Carol WebSocket frames').toBeUndefined();

    // Unauthenticated public API must NEVER expose the private message.
    const publicJson = JSON.stringify(await getPublicIncident(shareToken));
    expect(publicJson, 'Private message leaked into public GET /api/incidents/:token').not.toContain(secretText);
  } catch (err) {
    await attachReproOnFail(testInfo, pageC, '4-private-message-privacy', steps, err);
  } finally {
    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  }
});

test('5. Moved pin appears once, in its new place, for everyone', async ({ browser }, testInfo) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  const steps = [
    'Start an incident and join as Alice and Bob.',
    'As Alice, type label "Staging Point", click Place pin, and click the map.',
    'Confirm both Alice and Bob see 1 pin named "Staging Point" at v1.',
    'As Alice, click Move next to "Staging Point" and click a different spot on the map.',
    'Confirm both Alice and Bob see EXACTLY 1 active pin named "Staging Point", at v2, with different coordinates from v1.',
  ];

  try {
    const { shareUrl } = await startIncident(pageA);
    await joinIncident(pageA, shareUrl, { name: 'Alice', fakeLat: 18.5204, fakeLng: 73.8567 });
    await joinIncident(pageB, shareUrl, { name: 'Bob', fakeLat: 18.5210, fakeLng: 73.8575 });

    // Wait for the map canvas to be ready and sized.
    const canvas = pageA.locator('.incident-map-canvas canvas').first();
    await expect(canvas).toBeVisible({ timeout: RECOVERY_TIMEOUT_MS });
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas has no bounding box');

    // Place pin v1 near left-center of map.
    await pageA.getByPlaceholder('Pin or area label').fill('Staging Point');
    await pageA.getByRole('button', { name: /Place pin/i }).click();
    await pageA.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.45);

    let v1Points: Array<{ latitude: number; longitude: number }> | undefined;
    await expect
      .poll(
        async () => {
          const anns = await readMapAnnotations(pageB);
          const match = anns.find((a) => a.label === 'Staging Point');
          if (match) v1Points = match.points;
          return { count: anns.length, version: match?.version ?? 0 };
        },
        { timeout: SYNC_TIMEOUT_MS, message: 'Bob must see Staging Point v1' },
      )
      .toEqual({ count: 1, version: 1 });

    // Move pin to a clearly different spot near right-center of map.
    await pageA.getByRole('button', { name: /^Move$/i }).click();
    await pageA.mouse.click(box.x + box.width * 0.72, box.y + box.height * 0.65);

    await expect
      .poll(
        async () => {
          const annsA = await readMapAnnotations(pageA);
          const annsB = await readMapAnnotations(pageB);
          const pinA = annsA.find((a) => a.label === 'Staging Point');
          const pinB = annsB.find((a) => a.label === 'Staging Point');
          const moved =
            Boolean(pinB && v1Points) &&
            (pinB!.points[0].latitude !== v1Points![0].latitude ||
              pinB!.points[0].longitude !== v1Points![0].longitude);
          const sameCoords =
            Boolean(pinA && pinB) &&
            pinA!.points[0].latitude === pinB!.points[0].latitude &&
            pinA!.points[0].longitude === pinB!.points[0].longitude;
          return {
            countA: annsA.length,
            countB: annsB.length,
            versionA: pinA?.version ?? 0,
            versionB: pinB?.version ?? 0,
            moved,
            sameCoords,
          };
        },
        { timeout: SYNC_TIMEOUT_MS, message: 'Moved pin must appear once at the new location (v2) for everyone' },
      )
      .toEqual({
        countA: 1,
        countB: 1,
        versionA: 2,
        versionB: 2,
        moved: true,
        sameCoords: true,
      });
  } catch (err) {
    await attachReproOnFail(testInfo, pageB, '5-moved-pin', steps, err);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
