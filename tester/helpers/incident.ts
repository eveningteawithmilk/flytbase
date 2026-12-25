import { expect, type Page } from '@playwright/test';
import { COCKPIT_URL } from './control-api';

export interface DroneDebugMarker {
  droneId: string;
  name: string;
  latitude: number;
  longitude: number;
  flightStatus: string;
  state: string;
  ageMs: number;
}

export interface AnnotationDebugMarker {
  id: string;
  kind: string;
  label: string;
  version: number;
  points: Array<{ latitude: number; longitude: number }>;
}

/**
 * Starts a new incident from the Cockpit page and returns its share URL and shareToken.
 */
export async function startIncident(page: Page): Promise<{ shareUrl: string; shareToken: string }> {
  await page.goto(COCKPIT_URL);
  const startBtn = page.getByTestId('start-incident-btn');
  await expect(startBtn).toBeVisible();
  await startBtn.click();
  await expect(page).toHaveURL(/\/incident\/[^/?#]+/);
  const shareUrl = page.url().split('?')[0];
  const match = /\/incident\/([^/?#]+)/.exec(shareUrl);
  if (!match) throw new Error(`Could not extract shareToken from URL: ${shareUrl}`);
  return { shareUrl, shareToken: match[1] };
}

/**
 * Opens an incident link with fake coordinates and joins with the given name.
 * Optionally performs a quick double-click on Join to catch duplicate-participant bugs.
 */
export async function joinIncident(
  page: Page,
  shareUrl: string,
  opts: { name: string; fakeLat: number; fakeLng: number; doubleClick?: boolean },
): Promise<void> {
  const url = `${shareUrl}?fakeLat=${opts.fakeLat}&fakeLng=${opts.fakeLng}`;
  await page.goto(url);
  const nameInput = page.getByPlaceholder('Your name');
  await expect(nameInput).toBeVisible();
  await nameInput.fill(opts.name);

  const joinBtn = page.getByRole('button', { name: /^Join$/i });
  if (opts.doubleClick) {
    await joinBtn.dblclick();
  } else {
    await joinBtn.click();
  }

  // Wait until the participant view (map + participants panel) is shown.
  await expect(page.getByRole('heading', { name: /Incident map/i })).toBeVisible();
}

/**
 * Reads participant names shown in the Participants panel.
 */
export async function readParticipantNames(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const headings = Array.from(document.querySelectorAll('h2'));
    const h = headings.find((el) => /participants/i.test(el.textContent ?? ''));
    const panel = h?.closest('.panel');
    if (!panel) return [];
    const items = Array.from(panel.querySelectorAll('.incident-person > span:first-child'));
    return items.map((el) => (el.textContent ?? '').trim()).filter(Boolean);
  });
}

/**
 * Reads all drone markers rendered on the incident map via the test-only readout.
 */
export async function readDroneMarkers(page: Page): Promise<DroneDebugMarker[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __INCIDENT_MAP_DRONES_DEBUG__?: () => DroneDebugMarker[] };
    if (typeof w.__INCIDENT_MAP_DRONES_DEBUG__ === 'function') {
      return w.__INCIDENT_MAP_DRONES_DEBUG__();
    }
    const nodes = Array.from(document.querySelectorAll('[data-testid^="map-drone-"]'));
    return nodes.map((n) => ({
      droneId: (n.getAttribute('data-testid') ?? '').replace('map-drone-', ''),
      name: n.getAttribute('data-name') ?? '',
      latitude: Number(n.getAttribute('data-lat') ?? 0),
      longitude: Number(n.getAttribute('data-lng') ?? 0),
      flightStatus: n.getAttribute('data-flight-status') ?? '',
      state: n.getAttribute('data-state') ?? '',
      ageMs: Number(n.getAttribute('data-age-ms') ?? 0),
    }));
  });
}

/**
 * Reads all active map annotations via the test-only readout.
 */
export async function readMapAnnotations(page: Page): Promise<AnnotationDebugMarker[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __INCIDENT_MAP_ANNOTATIONS_DEBUG__?: () => AnnotationDebugMarker[] };
    if (typeof w.__INCIDENT_MAP_ANNOTATIONS_DEBUG__ === 'function') {
      return w.__INCIDENT_MAP_ANNOTATIONS_DEBUG__();
    }
    const nodes = Array.from(document.querySelectorAll('[data-testid^="map-annotation-"]'));
    return nodes.map((n) => ({
      id: (n.getAttribute('data-testid') ?? '').replace('map-annotation-', ''),
      kind: n.getAttribute('data-kind') ?? '',
      label: n.getAttribute('data-label') ?? '',
      version: Number(n.getAttribute('data-version') ?? 0),
      points: JSON.parse(n.getAttribute('data-points') ?? '[]'),
    }));
  });
}

/**
 * Reads every visible badge text that equals "live" (case-insensitive, ignoring "live · 0s ago" prefix).
 */
export async function findVisibleLiveBadges(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const badges = Array.from(document.querySelectorAll('.badge'));
    return badges
      .map((el) => (el.textContent ?? '').trim())
      .filter((txt) => /^live\b/i.test(txt));
  });
}

/**
 * Reads rendered message texts in the Messages panel.
 */
export async function readVisibleMessages(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.incident-msg-text'));
    return items.map((el) => (el.textContent ?? '').trim());
  });
}

/**
 * Reads event log raw text for the current viewer.
 */
export async function readEventLogText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const list = document.querySelector('.incident-events');
    return (list?.textContent ?? '').trim();
  });
}

/**
 * Saves plain-English reproduction steps and a full-page screenshot under tester/artifacts/.
 */
export async function saveFailureEvidence(
  page: Page,
  scenarioSlug: string,
  steps: string[],
  problem: string,
): Promise<{ screenshotPath: string; reproPath: string }> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = path.join(process.cwd(), 'artifacts', scenarioSlug);
  fs.mkdirSync(dir, { recursive: true });
  const screenshotPath = path.join(dir, 'failure.png');
  const reproPath = path.join(dir, 'repro.md');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  const md = [
    `# Failure: ${scenarioSlug}`,
    '',
    `**Problem:** ${problem}`,
    '',
    '## Steps to reproduce',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    `**Screenshot:** \`${screenshotPath}\``,
    '',
  ].join('\n');
  fs.writeFileSync(reproPath, md, 'utf8');
  return { screenshotPath, reproPath };
}
