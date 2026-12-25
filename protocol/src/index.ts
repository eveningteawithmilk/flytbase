export const ORG_ID = 'flytbase';

export type FlightStatus = 'standby' | 'taking_off' | 'in_flight' | 'landing';

export type DroneAttribute =
  | 'heartbeat'
  | 'global_position'
  | 'attitude'
  | 'battery'
  | 'flight_status'
  | 'alerts'
  | 'video';

export type DockAttribute = 'heartbeat' | 'dock';

export type TelemetryAttribute = DroneAttribute | DockAttribute;

export const DRONE_ATTRIBUTES: DroneAttribute[] = [
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
];

export const DOCK_ATTRIBUTES: DockAttribute[] = ['heartbeat', 'dock'];

export function topic(orgId: string, deviceId: string, attribute: TelemetryAttribute): string {
  return `${orgId}/${deviceId}/telemetry/${attribute}`;
}

export interface ParsedTopic {
  orgId: string;
  deviceId: string;
  attribute: TelemetryAttribute;
}

export function parseTopic(t: string): ParsedTopic | null {
  const parts = t.split('/');
  if (parts.length !== 4 || parts[2] !== 'telemetry') return null;
  return { orgId: parts[0], deviceId: parts[1], attribute: parts[3] as TelemetryAttribute };
}

export interface HeartbeatPayload {
  connected: boolean;
  system_time: number;
  device_heartbeat_timestamp: number;
}

export interface GlobalPositionPayload {
  position: {
    latitude: number;
    longitude: number;
    height: number;
    elevation: number;
    gps_satellites: number;
  };
  speed: { horizontal: number; vertical: number };
  home_position: { latitude: number; longitude: number; distance: number };
  timestamp: number;
}

export interface AttitudePayload {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface BatteryPayload {
  percent: number;
  voltage: number;
  temperature: number;
  remaining_flight_time: number;
}

export interface FlightStatusPayload {
  flight_status: FlightStatus;
  mode: 'auto' | 'manual';
  in_air: boolean;
  armed: boolean;
}

export interface AlertPayload {
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  timestamp: number;
}

export interface VideoPayload {
  enabled: boolean;
  url: string | null;
}

export type DockStatus = 'closed' | 'opening' | 'open' | 'closing';

export interface DockPayload {
  status: DockStatus;
  dock_location: { latitude: number; longitude: number; altitude: number };
  weather: {
    temperature: number;
    humidity: number;
    rainfall: number;
    wind: { speed: number; direction: number };
  };
}

export type CommandType = 'takeoff' | 'land';

export interface Command {
  deviceId: string;
  type: CommandType;
}

export interface CommandAck {
  ok: boolean;
  error?: string;
}

export interface SimControl {
  action: 'start' | 'stop' | 'reset';
  speed?: number;
}

export interface VideoControl {
  action: 'start' | 'stop';
  deviceId?: string;
}

export interface DeviceInfo {
  id: string;
  type: 'drone' | 'dock';
  name: string;
  dockId?: string;
  droneId?: string;
}

export interface DroneSnapshot {
  id: string;
  status: FlightStatus;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
}

export interface SimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, DroneSnapshot>;
}

export const DEVICES_TOPIC = 'devices';

export interface AddDroneRequest {
  name?: string;
  latitude?: number;
  longitude?: number;
}

export interface PublishMessage {
  topic: string;
  payload: unknown;
}

export const CLIENT_EVENTS = {
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
  COMMAND: 'command',
} as const;

export const SIM_EVENTS = {
  PUBLISH: 'publish',
} as const;

export type FaultKind =
  | 'socket-kick'
  | 'socket-refuse'
  | 'socket-delay'
  | 'socket-drop'
  | 'sim-offline'
  | 'drone-power-loss'
  | 'video-freeze'
  | 'video-stutter'
  | 'video-degrade'
  | 'video-flicker';

export const FAULT_KINDS: FaultKind[] = [
  'socket-kick',
  'socket-refuse',
  'socket-delay',
  'socket-drop',
  'sim-offline',
  'drone-power-loss',
  'video-freeze',
  'video-stutter',
  'video-degrade',
  'video-flicker',
];

export interface FaultRequest {
  kind: FaultKind;
  /** Video faults only: one drone, or every drone when omitted. */
  deviceId?: string;
  /** How long the fault stays active. Omitted = until cleared (kick is instantaneous). */
  seconds?: number;
  /** socket-delay: milliseconds; socket-drop: percent 0..100; video-flicker: restart period in seconds. */
  value?: number;
}

export interface ActiveFault {
  kind: FaultKind;
  deviceId?: string;
  /** Epoch ms when it clears itself, or null when it stays until cleared. */
  until: number | null;
  value?: number;
}

export * from './location.js';

export type IncidentStatus = 'active' | 'ended';

export type ParticipantStatus = 'connected' | 'offline' | 'left';

export type IncidentEventType =
  | 'created'
  | 'joined'
  | 'disconnected'
  | 'reconnected'
  | 'left'
  | 'location_updated'
  | 'location_unavailable'
  | 'simulator_status'
  | 'drone_status'
  | 'drone_position'
  | 'drone_alert'
  | 'annotation_added'
  | 'annotation_moved'
  | 'annotation_removed'
  | 'message_sent'
  | 'ended';

export type AnnotationKind = 'pin' | 'area';

export interface IncidentAnnotation {
  id: string;
  kind: AnnotationKind;
  label: string;
  /** 1 point for pin, 3+ points for area. */
  points: import('./location.js').LatLng[];
  version: number;
  removed: boolean;
  createdById: string;
  createdByName: string;
  updatedById: string;
  updatedByName: string;
  createdAt: number;
  updatedAt: number;
}

export type MessageReceiptStatus = 'sent' | 'delivered' | 'seen';

export interface IncidentMessage {
  id: string;
  clientMessageId: string;
  senderId: string;
  senderName: string;
  /** Empty array means broadcast to everyone; non-empty means private to those participant IDs. */
  recipientIds: string[];
  text: string;
  /** Resized JPEG/PNG/WebP data URL, or null when text-only. */
  photoDataUrl: string | null;
  createdAt: number;
  /** Delivery status keyed by recipient participantId. */
  receipts: Record<string, MessageReceiptStatus>;
}

export const MESSAGE_LIMITS = {
  MAX_TEXT_LENGTH: 500,
  /** Target size on the client after shrinking on canvas. */
  TARGET_PHOTO_BYTES: 200 * 1024,
  /** Hard server-side limit (bytes of photoDataUrl string) before rejecting without dropping the socket. */
  MAX_PHOTO_DATA_URL_BYTES: 350 * 1024,
  /** Explicit Socket.IO maxHttpBufferSize so oversized payloads do not silently disconnect clients. */
  SOCKET_MAX_HTTP_BUFFER_BYTES: 1024 * 1024,
} as const;

export interface IncidentEvent {
  seq: number;
  type: IncidentEventType;
  timestamp: number;
  participantId?: string;
  participantName?: string;
  deviceId?: string;
  message?: string;
  location?: import('./location.js').IncidentLocationEventData;
  reason?: string;
  annotation?: IncidentAnnotation;
  chatMessage?: IncidentMessage;
}

export interface IncidentTelemetryMessage {
  topic: string;
  payload: unknown;
  /** Server timestamp when this value was first received (never overwritten on replay). */
  receivedAt: number;
}

export interface IncidentParticipant {
  id: string;
  name: string;
  status: ParticipantStatus;
  joinedAt: number;
  lastSeenAt: number;
  locationStatus: import('./location.js').LocationStatus;
  locationUnavailableReason?: 'denied' | 'error' | 'unsupported';
  location: import('./location.js').ParticipantLocation | null;
}

export interface IncidentInfo {
  shareToken: string;
  status: IncidentStatus;
  createdAt: number;
  endedAt: number | null;
  serverTime: number;
  simulatorConnected: boolean;
  participants: IncidentParticipant[];
  /** Active (non-removed) annotations at their latest version. */
  annotations: IncidentAnnotation[];
  /** All annotation versions including earlier and removed versions for review. */
  annotationHistory: IncidentAnnotation[];
  /** Messages visible to the requesting viewer (broadcast only for unauthenticated GET). */
  messages: IncidentMessage[];
  events: IncidentEvent[];
}

export interface CreateIncidentResponse {
  shareToken: string;
  ownerToken: string;
  incident: IncidentInfo;
}

export interface JoinIncidentRequest {
  name: string;
  clientKey?: string;
}

export interface JoinIncidentResponse {
  participantId: string;
  participantToken: string;
  incident: IncidentInfo;
}

export const INCIDENT_EVENTS = {
  STATE: 'incident:state',
  ENDED: 'incident:ended',
  TELEMETRY: 'incident:telemetry',
  LOCATION: 'incident:location',
  LOCATION_UNAVAILABLE: 'incident:location_unavailable',
  TIME_SYNC: 'incident:time_sync',
  ANNOTATION_UPSERT: 'incident:annotation_upsert',
  ANNOTATION_REMOVE: 'incident:annotation_remove',
  MESSAGE_SEND: 'incident:message_send',
  MESSAGE_NEW: 'incident:message_new',
  MESSAGE_DELIVERED: 'incident:message_delivered',
  MESSAGE_SEEN: 'incident:message_seen',
  MESSAGE_RECEIPT: 'incident:message_receipt',
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
} as const;
