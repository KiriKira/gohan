import { useEffect, useRef } from "react";
import {
  Map as MLMap,
  LngLatBounds,
  Marker,
  AttributionControl,
  setWorkerUrl,
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre resolves its worker relative to its own module URL, which bundling breaks
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

setWorkerUrl(workerUrl);
import type { PlaceSummary } from "./api";
import { NO_VERDICT, VERDICT_META, WANT, type Verdict } from "./verdict";
import { genreEmoji, mainGenre } from "./genres";
import { lang, t } from "./i18n";

const STYLE_URL = "https://tiles.openfreemap.org/styles/positron";
const VIEW_KEY = "gohan:view";
const TOKYO: [number, number] = [139.7454, 35.6795];

export interface MapApi {
  flyTo(lng: number, lat: number, zoom?: number): void;
  center(): { lat: number; lng: number };
  locate(): void;
  fit(places: PlaceSummary[], animate?: boolean): void;
}

/** The part of the map not covered by the panel / sheet / top bar */
export interface ViewBounds {
  w: number;
  s: number;
  e: number;
  n: number;
}

interface Props {
  places: PlaceSummary[];
  /** Pins of places on this person's 想吃 list get a pink ring */
  meId: number | null;
  selectedId: string | null;
  onSelect(id: string | null): void;
  padding: { left: number; bottom: number };
  onReady(api: MapApi): void;
  /** Called when the map comes to rest (not while it moves) */
  onView?(b: ViewBounds): void;
}

/** Draws a teardrop pin: verdict colour, genre emoji (2× for crisp rendering). */
function pinImage(color: string, emoji: string, ring = "#ffffff") {
  const r = 2;
  const w = 44 * r;
  const h = 54 * r;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  const cx = w / 2;
  const cy = 21 * r;
  const rad = 18 * r;
  g.shadowColor = "rgba(40,25,10,.35)";
  g.shadowBlur = 6 * r;
  g.shadowOffsetY = 2 * r;
  g.beginPath();
  g.arc(cx, cy, rad, Math.PI * 0.8, Math.PI * 2.2);
  g.lineTo(cx, cy + rad + 11 * r);
  g.closePath();
  g.fillStyle = ring;
  g.fill();
  g.shadowColor = "transparent";
  g.beginPath();
  g.arc(cx, cy, rad - 3 * r, 0, Math.PI * 2);
  g.fillStyle = color;
  g.fill();
  g.font = `${19 * r}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(emoji, cx, cy + 1.5 * r);
  return { width: w, height: h, data: new Uint8Array(g.getImageData(0, 0, w, h).data.buffer) };
}

function toGeoJSON(places: PlaceSummary[], meId: number | null) {
  return {
    type: "FeatureCollection" as const,
    features: places.map((p) => ({
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [p.lng, p.lat] },
      properties: {
        id: p.id,
        name: p.name,
        verdict: p.verdict ?? "none",
        // Image id "pin-<verdict>-<genre key>[-want]", drawn on first use (see the resolver below)
        icon: `pin-${p.verdict ?? "none"}-${mainGenre(p.genre) ?? "other"}${meId != null && p.want_by.includes(meId) ? "-want" : ""}`,
      },
    })),
  };
}

function labelsName(field: unknown): boolean {
  const f = JSON.stringify(field ?? "");
  return /name/.test(f) && !/ref/.test(f);
}

/** Warm up the neutral positron basemap so it feels like paper. */
function tintBasemap(map: MLMap) {
  for (const layer of map.getStyle().layers ?? []) {
    const id = layer.id;
    try {
      if (layer.type === "background") map.setPaintProperty(id, "background-color", "#f4f0e8");
      else if (layer.type === "fill" && /water/.test(id)) map.setPaintProperty(id, "fill-color", "#cddfe4");
      else if (layer.type === "fill" && /park|landcover|wood|grass/.test(id)) map.setPaintProperty(id, "fill-color", "#e2e9d6");
      else if (layer.type === "fill" && /building/.test(id)) map.setPaintProperty(id, "fill-color", "#ebe5da");
      else if (layer.type === "line" && /water|river/.test(id)) map.setPaintProperty(id, "line-color", "#bcd3da");
      else if (layer.type === "symbol" && labelsName(layer.layout?.["text-field"])) {
        // Prefer Japanese names on a map of Japan. Only name labels: road shields show the
        // route number ({ref}) on a box sized for it, and get empty or clipped boxes otherwise.
        map.setLayoutProperty(
          id,
          "text-field",
          lang() === "en"
            ? ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]]
            : ["coalesce", ["get", "name:ja"], ["get", "name"]],
        );
      }
    } catch {
      /* layer without that property */
    }
  }
}

export function MapView({ places, meId, selectedId, onSelect, padding, onReady, onView }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const loaded = useRef(false);
  const whenReady = useRef<(() => void)[]>([]);
  const placesRef = useRef(places);
  const meIdRef = useRef(meId);
  meIdRef.current = meId;
  const onSelectRef = useRef(onSelect);
  const meMarker = useRef<Marker | null>(null);
  placesRef.current = places;
  onSelectRef.current = onSelect;
  const onViewRef = useRef(onView);
  onViewRef.current = onView;

  useEffect(() => {
    const saved = (() => {
      try {
        return JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null") as { c: [number, number]; z: number } | null;
      } catch {
        return null;
      }
    })();
    const map = new MLMap({
      container: el.current!,
      style: STYLE_URL,
      center: saved?.c ?? TOKYO,
      zoom: saved?.z ?? 11,
      attributionControl: false,
      maxPitch: 0,
      dragRotate: false,
      localIdeographFontFamily: '"PingFang SC","Hiragino Sans","Noto Sans CJK JP","Noto Sans JP",sans-serif',
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new AttributionControl({ compact: true }), "bottom-left");
    mapRef.current = map;

    map.on("load", () => {
      tintBasemap(map);
      // verdict × genre would be ~200 bitmaps: draw each one the first time a pin needs it
      // (MapLibre 6: a resolver, not the styleimagemissing event, can supply the image)
      map.setMissingStyleImageResolver((id) => {
        const m = /^pin-(\w+)-(\w+?)(-want)?$/.exec(id);
        if (!m || map.hasImage(id)) return;
        const color = m[1] in VERDICT_META ? VERDICT_META[m[1] as Verdict].color : NO_VERDICT.color;
        map.addImage(id, pinImage(color, genreEmoji(m[2] === "other" ? null : m[2]), m[3] ? WANT.color : undefined), { pixelRatio: 2 });
      });

      map.addSource("places", {
        type: "geojson",
        data: toGeoJSON(placesRef.current, meIdRef.current),
        cluster: true,
        clusterRadius: 42,
        clusterMaxZoom: 12,
      });
      map.addLayer({
        id: "clusters",
        type: "circle",
        source: "places",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": "#1d1a16",
          "circle-opacity": 0.88,
          "circle-radius": ["step", ["get", "point_count"], 17, 10, 21, 40, 26],
          "circle-stroke-width": 3,
          "circle-stroke-color": "#fffaf2",
        },
      });
      map.addLayer({
        id: "cluster-count",
        type: "symbol",
        source: "places",
        filter: ["has", "point_count"],
        layout: {
          "text-field": ["get", "point_count_abbreviated"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 13,
          "text-allow-overlap": true,
        },
        paint: { "text-color": "#fffaf2" },
      });
      map.addLayer({
        id: "pins",
        type: "symbol",
        source: "places",
        filter: ["!", ["has", "point_count"]],
        layout: {
          "icon-image": ["get", "icon"],
          "icon-anchor": "bottom",
          "icon-allow-overlap": true,
          "icon-size": ["interpolate", ["linear"], ["zoom"], 9, 0.75, 14, 1],
          "symbol-sort-key": ["match", ["get", "verdict"], "must", 0, "ok", 1, "filler", 2, "bad", 3, 4],
          "text-field": ["step", ["zoom"], "", 13.5, ["get", "name"]],
          "text-font": ["Noto Sans Bold"],
          "text-size": 12,
          "text-anchor": "top",
          "text-offset": [0, 0.25],
          "text-optional": true,
          "text-max-width": 9,
        },
        paint: { "text-color": "#2a241d", "text-halo-color": "#fffaf2", "text-halo-width": 1.6 },
      });
      map.addLayer({
        id: "pin-selected",
        type: "symbol",
        source: "places",
        filter: ["==", ["get", "id"], ""],
        layout: {
          "icon-image": ["get", "icon"],
          "icon-anchor": "bottom",
          "icon-allow-overlap": true,
          "icon-size": 1.4,
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 13,
          "text-anchor": "top",
          "text-offset": [0, 0.3],
          "text-allow-overlap": true,
        },
        paint: { "text-color": "#1d1a16", "text-halo-color": "#fffaf2", "text-halo-width": 2 },
      });
      loaded.current = true;
      whenReady.current.splice(0).forEach((fn) => fn());
    });

    const clickPin = (e: MapLayerMouseEvent) => {
      const id = e.features?.[0]?.properties?.id as string | undefined;
      if (id) onSelectRef.current(id);
    };
    map.on("click", "pins", clickPin);
    map.on("click", "pin-selected", clickPin);
    map.on("click", "clusters", async (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const src = map.getSource("places") as GeoJSONSource;
      const zoom = await src.getClusterExpansionZoom(f.properties.cluster_id as number);
      map.easeTo({ center: (f.geometry as unknown as { coordinates: [number, number] }).coordinates, zoom: zoom + 0.5 });
    });
    map.on("click", (e) => {
      const hits = map.queryRenderedFeatures(e.point, { layers: ["pins", "pin-selected", "clusters"] });
      if (!hits.length) onSelectRef.current(null);
    });
    for (const layer of ["pins", "pin-selected", "clusters"]) {
      map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
    }
    const reportView = () => {
      if (!onViewRef.current) return;
      // Visible = the canvas minus the padding (panel, sheet, top bar)
      const p = map.getPadding();
      const pad = { top: p.top ?? 0, left: p.left ?? 0, right: p.right ?? 0, bottom: p.bottom ?? 0 };
      const el = map.getCanvas();
      const [w, h] = [el.clientWidth, el.clientHeight];
      const corners = [
        [pad.left, pad.top],
        [w - pad.right, pad.top],
        [pad.left, h - pad.bottom],
        [w - pad.right, h - pad.bottom],
      ].map(([x, y]) => map.unproject([x, y]));
      onViewRef.current({
        w: Math.min(...corners.map((c) => c.lng)),
        e: Math.max(...corners.map((c) => c.lng)),
        s: Math.min(...corners.map((c) => c.lat)),
        n: Math.max(...corners.map((c) => c.lat)),
      });
    };
    map.on("moveend", () => {
      const c = map.getCenter();
      localStorage.setItem(VIEW_KEY, JSON.stringify({ c: [c.lng, c.lat], z: map.getZoom() }));
      reportView();
    });
    map.once("idle", reportView);

    onReady({
      flyTo: (lng, lat, zoom) => map.flyTo({ center: [lng, lat], zoom: zoom ?? Math.max(map.getZoom(), 15), speed: 1.6 }),
      center: () => {
        const c = map.getCenter();
        return { lat: c.lat, lng: c.lng };
      },
      locate: () => {
        navigator.geolocation?.getCurrentPosition(
          (pos) => {
            const ll: [number, number] = [pos.coords.longitude, pos.coords.latitude];
            if (!meMarker.current) {
              const dot = document.createElement("div");
              dot.className = "me-dot";
              meMarker.current = new Marker({ element: dot });
            }
            meMarker.current.setLngLat(ll).addTo(map);
            map.flyTo({ center: ll, zoom: Math.max(map.getZoom(), 15) });
          },
          () => alert(t("无法获取位置")),
          { enableHighAccuracy: true, timeout: 10000 },
        );
      },
      fit: (ps, animate) => {
        if (!ps.length) return;
        const b = new LngLatBounds();
        ps.forEach((p) => b.extend([p.lng, p.lat]));
        map.fitBounds(b, {
          padding: { top: 70, bottom: 50, left: 50, right: 60 }, // added to the map padding (panel / sheet)
          maxZoom: 15,
          duration: animate ? 1100 : 0,
          essential: true,
          // gentle ease-in-out so the zoom reads as a single "glide"
          easing: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
        });
      },
    });
    return () => map.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Data updates
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => (map.getSource("places") as GeoJSONSource | undefined)?.setData(toGeoJSON(places, meId));
    if (loaded.current) apply();
    else whenReady.current.push(apply);
  }, [places, meId]);

  // Selection highlight
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      map.setFilter("pin-selected", ["==", ["get", "id"], selectedId ?? ""]);
      map.setFilter("pins", ["all", ["!", ["has", "point_count"]], ["!=", ["get", "id"], selectedId ?? ""]]);
    };
    if (loaded.current) apply();
    else whenReady.current.push(apply);
  }, [selectedId]);

  // Keep content visible beside the side panel / bottom sheet
  useEffect(() => {
    mapRef.current?.easeTo({ padding: { left: padding.left, bottom: padding.bottom, top: 70, right: 0 }, duration: 300 });
  }, [padding.left, padding.bottom]);

  return <div ref={el} className="map" />;
}
