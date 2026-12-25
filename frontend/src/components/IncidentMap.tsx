import { useCallback, useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import { formatLocationAge } from '@cockpit/protocol';
import type { LocationDisplayState } from '@cockpit/protocol';
import { config, type MapTiles } from '../config';

export interface IncidentMapMarker {
  participantId: string;
  name: string;
  latitude: number;
  longitude: number;
  state: LocationDisplayState;
  ageMs: number;
}

declare global {
  interface Window {
    __INCIDENT_MAP_DEBUG__?: () => IncidentMapMarker[];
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

function fitCameraToMarkers(viewer: Cesium.Viewer, markers: IncidentMapMarker[]): void {
  if (viewer.isDestroyed() || markers.length === 0) return;

  if (markers.length === 1) {
    const m = markers[0];
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(m.longitude, m.latitude, 1500),
      orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 },
    });
    viewer.scene.requestRender();
    return;
  }

  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const m of markers) {
    west = Math.min(west, m.longitude);
    east = Math.max(east, m.longitude);
    south = Math.min(south, m.latitude);
    north = Math.max(north, m.latitude);
  }
  const padLon = Math.max(0.002, (east - west) * 0.35);
  const padLat = Math.max(0.002, (north - south) * 0.35);
  viewer.camera.setView({
    destination: Cesium.Rectangle.fromDegrees(west - padLon, south - padLat, east + padLon, north + padLat),
    orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 },
  });
  viewer.scene.requestRender();
}

export function IncidentMap({ markers }: { markers: IncidentMapMarker[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const entitiesRef = useRef<Map<string, Cesium.Entity>>(new Map());
  const markersRef = useRef<IncidentMapMarker[]>(markers);
  const fittedIdsKeyRef = useRef<string>('');
  const [mapError, setMapError] = useState<string | null>(null);

  markersRef.current = markers;

  useEffect(() => {
    window.__INCIDENT_MAP_DEBUG__ = () => markersRef.current.map((m) => ({ ...m }));
    return () => {
      delete window.__INCIDENT_MAP_DEBUG__;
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

    for (const m of markers) {
      seen.add(m.participantId);
      const color = Cesium.Color.fromCssColorString(STATE_COLORS[m.state] ?? '#8a8a93');
      const alpha = m.state === 'stale' ? 0.65 : m.state === 'disconnected' ? 0.55 : 1;
      const position = Cesium.Cartesian3.fromDegrees(m.longitude, m.latitude, 0);
      const labelText = `${m.name} · ${m.state} · ${formatLocationAge(m.ageMs)}`;

      const existing = map.get(m.participantId);
      if (existing) {
        existing.position = new Cesium.ConstantPositionProperty(position);
        if (existing.point) {
          existing.point.color = new Cesium.ConstantProperty(color.withAlpha(alpha));
        }
        if (existing.label) {
          existing.label.text = new Cesium.ConstantProperty(labelText);
          existing.label.fillColor = new Cesium.ConstantProperty(color);
        }
      } else {
        const entity = viewer.entities.add({
          id: `participant-${m.participantId}`,
          position,
          point: {
            pixelSize: 12,
            color: color.withAlpha(alpha),
            outlineColor: Cesium.Color.WHITE,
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
        map.set(m.participantId, entity);
      }
    }

    for (const [id, entity] of map.entries()) {
      if (!seen.has(id)) {
        viewer.entities.remove(entity);
        map.delete(id);
      }
    }

    // Re-fit the camera only when the set of participant IDs with locations changes,
    // so new participants are never stuck off-screen while manual panning is preserved.
    const idsKey = markers
      .map((m) => m.participantId)
      .sort()
      .join(',');
    if (idsKey && idsKey !== fittedIdsKeyRef.current) {
      fittedIdsKeyRef.current = idsKey;
      fitCameraToMarkers(viewer, markers);
    } else {
      viewer.scene.requestRender();
    }
  }, [markers]);

  const handleFitAll = useCallback(() => {
    const viewer = viewerRef.current;
    if (viewer) fitCameraToMarkers(viewer, markersRef.current);
  }, []);

  return (
    <div className="incident-map-wrap">
      <div ref={containerRef} className="incident-map-canvas" />
      {mapError && <div className="incident-map-error">{mapError}</div>}
      {!mapError && markers.length === 0 && (
        <div className="incident-map-empty muted">No participant locations yet</div>
      )}
      {markers.length > 0 && (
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
    </div>
  );
}
