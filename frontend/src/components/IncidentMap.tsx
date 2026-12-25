import { useCallback, useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import { formatLocationAge } from '@cockpit/protocol';
import type { FreshnessState, LocationDisplayState } from '@cockpit/protocol';
import { config, type MapTiles } from '../config';

export interface IncidentMapMarker {
  participantId: string;
  name: string;
  latitude: number;
  longitude: number;
  state: LocationDisplayState;
  ageMs: number;
}

export interface IncidentMapDrone {
  droneId: string;
  name: string;
  latitude: number;
  longitude: number;
  flightStatus: string;
  state: FreshnessState;
  ageMs: number;
}

declare global {
  interface Window {
    __INCIDENT_MAP_DEBUG__?: () => IncidentMapMarker[];
    __INCIDENT_MAP_DRONES_DEBUG__?: () => IncidentMapDrone[];
  }
}

const STATE_COLORS: Record<LocationDisplayState, string> = {
  live: '#1eae6d',
  delayed: '#fdb022',
  stale: '#f16722',
  disconnected: '#f8473a',
  unavailable: '#8a8a93',
  left: '#6c6c73',
};

const DRONE_COLORS: Record<FreshnessState, string> = {
  live: '#6d8ad3',
  delayed: '#fdb022',
  stale: '#f16722',
  disconnected: '#f8473a',
  unavailable: '#8a8a93',
};

function createImageryProvider(kind: MapTiles): Cesium.UrlTemplateImageryProvider {
  if (kind === 'osm') {
    return new Cesium.UrlTemplateImageryProvider({
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      credit: '© OpenStreetMap contributors',
    });
  }
  return new Cesium.UrlTemplateImageryProvider({
    url: 'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    subdomains: ['0', '1', '2', '3'],
    credit: 'Google',
  });
}

function tuneScene(viewer: Cesium.Viewer): void {
  const { scene } = viewer;
  scene.terrainProvider = new Cesium.EllipsoidTerrainProvider();
  scene.globe.tileCacheSize = 500;
  scene.globe.maximumScreenSpaceError = 2;
  scene.highDynamicRange = false;
  scene.fog.enabled = false;
  scene.globe.enableLighting = false;
  scene.globe.showGroundAtmosphere = false;
  if (scene.sun) scene.sun.show = false;
  if (scene.moon) scene.moon.show = false;
  const ctrl = scene.screenSpaceCameraController;
  ctrl.minimumZoomDistance = 20;
  ctrl.maximumZoomDistance = 50000;
  ctrl.enableLook = false;
}

function fitCameraToPoints(
  viewer: Cesium.Viewer,
  points: Array<{ latitude: number; longitude: number }>,
): void {
  if (viewer.isDestroyed() || points.length === 0) return;

  if (points.length === 1) {
    const p = points[0];
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(p.longitude, p.latitude, 1500),
      orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 },
    });
    viewer.scene.requestRender();
    return;
  }

  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const p of points) {
    west = Math.min(west, p.longitude);
    east = Math.max(east, p.longitude);
    south = Math.min(south, p.latitude);
    north = Math.max(north, p.latitude);
  }
  const padLon = Math.max(0.002, (east - west) * 0.35);
  const padLat = Math.max(0.002, (north - south) * 0.35);
  viewer.camera.setView({
    destination: Cesium.Rectangle.fromDegrees(west - padLon, south - padLat, east + padLon, north + padLat),
    orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 },
  });
  viewer.scene.requestRender();
}

export function IncidentMap({
  markers,
  drones = [],
}: {
  markers: IncidentMapMarker[];
  drones?: IncidentMapDrone[];
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const entitiesRef = useRef<Map<string, Cesium.Entity>>(new Map());
  const markersRef = useRef<IncidentMapMarker[]>(markers);
  const dronesRef = useRef<IncidentMapDrone[]>(drones);
  const fittedIdsKeyRef = useRef<string>('');
  const [mapError, setMapError] = useState<string | null>(null);

  markersRef.current = markers;
  dronesRef.current = drones;

  useEffect(() => {
    window.__INCIDENT_MAP_DEBUG__ = () => markersRef.current.map((m) => ({ ...m }));
    window.__INCIDENT_MAP_DRONES_DEBUG__ = () => dronesRef.current.map((d) => ({ ...d }));
    return () => {
      delete window.__INCIDENT_MAP_DEBUG__;
      delete window.__INCIDENT_MAP_DRONES_DEBUG__;
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || viewerRef.current) return;

    const imageryProvider = createImageryProvider(config.mapTiles);
    let tileErrors = 0;
    const removeTileError = imageryProvider.errorEvent.addEventListener((err) => {
      tileErrors += 1;
      console.error('[incident-map] tile error', err);
      if (tileErrors >= 3) {
        setMapError(`Map tiles failed to load (${config.mapTiles}). Check internet connection or try MAP_TILES=osm.`);
      }
    });

    let viewer: Cesium.Viewer;
    try {
      viewer = new Cesium.Viewer(el, {
        animation: false,
        timeline: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        fullscreenButton: false,
        shouldAnimate: false,
        sceneMode: Cesium.SceneMode.SCENE3D,
        selectionIndicator: false,
        useBrowserRecommendedResolution: true,
        baseLayerPicker: false,
        requestRenderMode: true,
        maximumRenderTimeChange: Infinity,
        scene3DOnly: true,
        showRenderLoopErrors: false,
        targetFrameRate: 30,
        geocoder: false,
        orderIndependentTranslucency: false,
        msaaSamples: 1,
        skyAtmosphere: false,
        skyBox: false,
        shadows: false,
        contextOptions: {
          allowTextureFilterAnisotropic: false,
          webgl: { powerPreference: 'high-performance', alpha: false, failIfMajorPerformanceCaveat: false },
        },
        baseLayer: new Cesium.ImageryLayer(imageryProvider),
      });
    } catch (e) {
      const msg = (e as Error)?.message ?? 'WebGL renderer unavailable';
      console.error('[incident-map] failed to initialize Cesium', e);
      setMapError(`Map renderer failed to start: ${msg}`);
      removeTileError();
      return;
    }

    tuneScene(viewer);
    const removeRenderError = viewer.scene.renderError.addEventListener((_scene, err) => {
      console.error('[incident-map] render error', err);
      setMapError(`Map render error: ${(err as Error)?.message ?? String(err)}`);
    });

    viewerRef.current = viewer;
    viewer.resize();
    viewer.scene.requestRender();

    return () => {
      removeTileError();
      removeRenderError();
      entitiesRef.current.clear();
      viewerRef.current = null;
      if (!viewer.isDestroyed()) viewer.destroy();
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;

    const map = entitiesRef.current;
    const seen = new Set<string>();

    const upsert = (
      key: string,
      lat: number,
      lng: number,
      colorHex: string,
      alpha: number,
      pixelSize: number,
      labelText: string,
      outlineHex: string,
    ) => {
      seen.add(key);
      const color = Cesium.Color.fromCssColorString(colorHex);
      const position = Cesium.Cartesian3.fromDegrees(lng, lat, 0);
      const existing = map.get(key);
      if (existing) {
        existing.position = new Cesium.ConstantPositionProperty(position);
        if (existing.point) existing.point.color = new Cesium.ConstantProperty(color.withAlpha(alpha));
        if (existing.label) {
          existing.label.text = new Cesium.ConstantProperty(labelText);
          existing.label.fillColor = new Cesium.ConstantProperty(color);
        }
      } else {
        const entity = viewer.entities.add({
          id: key,
          position,
          point: {
            pixelSize,
            color: color.withAlpha(alpha),
            outlineColor: Cesium.Color.fromCssColorString(outlineHex),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: labelText,
            font: '600 12px Inter, system-ui, sans-serif',
            fillColor: color,
            showBackground: true,
            backgroundColor: Cesium.Color.fromCssColorString('#111113').withAlpha(0.85),
            pixelOffset: new Cesium.Cartesian2(0, -22),
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
        map.set(key, entity);
      }
    };

    for (const m of markers) {
      upsert(
        `participant-${m.participantId}`,
        m.latitude,
        m.longitude,
        STATE_COLORS[m.state] ?? '#8a8a93',
        m.state === 'stale' ? 0.65 : m.state === 'disconnected' ? 0.55 : 1,
        12,
        `${m.name} · ${m.state} · ${formatLocationAge(m.ageMs)}`,
        '#ffffff',
      );
    }

    for (const d of drones) {
      upsert(
        `drone-${d.droneId}`,
        d.latitude,
        d.longitude,
        DRONE_COLORS[d.state] ?? '#8a8a93',
        d.state === 'stale' ? 0.65 : d.state === 'disconnected' ? 0.55 : 1,
        14,
        `${d.name} · ${d.flightStatus} · ${d.state} · ${formatLocationAge(d.ageMs)}`,
        '#92a7de',
      );
    }

    for (const [id, entity] of map.entries()) {
      if (!seen.has(id)) {
        viewer.entities.remove(entity);
        map.delete(id);
      }
    }

    const idsKey = [
      ...markers.map((m) => `p:${m.participantId}`),
      ...drones.map((d) => `d:${d.droneId}`),
    ]
      .sort()
      .join(',');
    if (idsKey && idsKey !== fittedIdsKeyRef.current) {
      fittedIdsKeyRef.current = idsKey;
      fitCameraToPoints(viewer, [...markers, ...drones]);
    } else {
      viewer.scene.requestRender();
    }
  }, [markers, drones]);

  const handleFitAll = useCallback(() => {
    const viewer = viewerRef.current;
    if (viewer) fitCameraToPoints(viewer, [...markersRef.current, ...dronesRef.current]);
  }, []);

  const hasPoints = markers.length > 0 || drones.length > 0;

  return (
    <div className="incident-map-wrap">
      <div ref={containerRef} className="incident-map-canvas" />
      {mapError && <div className="incident-map-error">{mapError}</div>}
      {!mapError && !hasPoints && (
        <div className="incident-map-empty muted">No participant or drone locations yet</div>
      )}
      {hasPoints && (
        <button type="button" className="btn btn-small incident-map-fit" onClick={handleFitAll}>
          Fit all
        </button>
      )}
      <div className="sr-only" data-testid="incident-map-markers" aria-hidden="true">
        {markers.map((m) => (
          <div
            key={m.participantId}
            data-testid={`map-marker-${m.participantId}`}
            data-name={m.name}
            data-lat={String(m.latitude)}
            data-lng={String(m.longitude)}
            data-state={m.state}
            data-age-ms={String(Math.round(m.ageMs))}
          />
        ))}
      </div>
      <div className="sr-only" data-testid="incident-map-drones" aria-hidden="true">
        {drones.map((d) => (
          <div
            key={d.droneId}
            data-testid={`map-drone-${d.droneId}`}
            data-name={d.name}
            data-lat={String(d.latitude)}
            data-lng={String(d.longitude)}
            data-state={d.state}
            data-flight-status={d.flightStatus}
            data-age-ms={String(Math.round(d.ageMs))}
          />
        ))}
      </div>
    </div>
  );
}
