export const API_URL = process.env.API_URL ?? 'http://localhost:4000';
export const COCKPIT_URL = process.env.COCKPIT_URL ?? 'http://localhost:4010';

export interface HealthStatus {
  status: string;
  simulator: string;
  video: string;
  uptime: number;
}

export async function getHealth(): Promise<HealthStatus> {
  const res = await fetch(`${API_URL}/api/health`);
  if (!res.ok) throw new Error(`GET /api/health failed with ${res.status}`);
  return (await res.json()) as HealthStatus;
}

export async function injectFault(body: {
  kind: string;
  deviceId?: string;
  seconds?: number;
  value?: number;
}): Promise<void> {
  const res = await fetch(`${API_URL}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST /api/control/fault (${body.kind}) failed (${res.status}): ${text}`);
  }
}

export async function clearAllFaults(): Promise<void> {
  const res = await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`DELETE /api/control/fault failed (${res.status}): ${text}`);
  }
}

export async function getPublicIncident(shareToken: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_URL}/api/incidents/${encodeURIComponent(shareToken)}`);
  if (!res.ok) throw new Error(`GET /api/incidents/${shareToken} failed (${res.status})`);
  const json = (await res.json()) as { incident: Record<string, unknown> };
  return json.incident;
}
