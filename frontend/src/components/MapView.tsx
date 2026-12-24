import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef } from "react";
import type { Point } from "../api";

export type PinKind = "restaurant" | "drop" | "rider" | "rider-offline" | "surge";

export interface Pin {
  id: string;
  at: Point;
  kind: PinKind;
  label?: string;
}

const EMOJI: Record<PinKind, string> = {
  restaurant: "🍽️",
  drop: "🏠",
  rider: "🛵",
  "rider-offline": "🛵",
  surge: "🔥",
};

function icon(kind: PinKind, label?: string) {
  const text = label ? `<span class="pin-label">${label.replace(/[<>&"]/g, "")}</span>` : "";
  return L.divIcon({
    className: `pin pin-${kind}`,
    html: `<span class="pin-dot" aria-hidden="true">${EMOJI[kind]}</span>${text}`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
  });
}

interface Props {
  pins: Pin[];
  /** A dashed line through these points, such as rider, restaurant, drop. */
  route?: Point[];
  /** Change this to fit the map to the pins again. */
  fitKey?: string;
  onPick?: (point: Point) => void;
  height?: number | string;
  label: string;
}

const BENGALURU: Point = { lat: 12.9716, lng: 77.5946 };

/** OpenStreetMap tiles with Leaflet, kept outside React's rendering: markers are moved, not redrawn. */
export function MapView({ pins, route, fitKey, onPick, height = 420, label }: Props) {
  const element = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const markers = useRef(new Map<string, { marker: L.Marker; kind: PinKind; label?: string }>());
  const line = useRef<L.Polyline | null>(null);
  const pick = useRef(onPick);
  pick.current = onPick;

  useEffect(() => {
    if (!element.current) return;
    const created = L.map(element.current, { zoomControl: true }).setView(pins[0]?.at ?? BENGALURU, 14);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(created);
    created.on("click", (event: L.LeafletMouseEvent) => pick.current?.({ lat: event.latlng.lat, lng: event.latlng.lng }));
    map.current = created;
    const known = markers.current;
    return () => {
      created.remove();
      map.current = null;
      known.clear();
      line.current = null;
    };
    // The map is created once; pins are synced by the effect below.
  }, []);

  useEffect(() => {
    const current = map.current;
    if (!current) return;
    const seen = new Set<string>();
    for (const pin of pins) {
      seen.add(pin.id);
      const existing = markers.current.get(pin.id);
      if (existing) {
        existing.marker.setLatLng(pin.at);
        if (existing.kind !== pin.kind || existing.label !== pin.label) {
          existing.marker.setIcon(icon(pin.kind, pin.label));
          existing.kind = pin.kind;
          existing.label = pin.label;
        }
      } else {
        const marker = L.marker(pin.at, { icon: icon(pin.kind, pin.label), keyboard: false }).addTo(current);
        markers.current.set(pin.id, { marker, kind: pin.kind, label: pin.label });
      }
    }
    for (const [id, { marker }] of markers.current) {
      if (!seen.has(id)) {
        marker.remove();
        markers.current.delete(id);
      }
    }
    if (route && route.length > 1) {
      if (line.current) line.current.setLatLngs(route);
      else line.current = L.polyline(route, { color: "#d92f16", weight: 3, dashArray: "6 8", opacity: 0.8 }).addTo(current);
    } else if (line.current) {
      line.current.remove();
      line.current = null;
    }
  }, [pins, route]);

  useEffect(() => {
    const current = map.current;
    if (!current || pins.length === 0) return;
    if (pins.length === 1) current.setView(pins[0]!.at, Math.max(current.getZoom(), 14));
    else current.fitBounds(L.latLngBounds(pins.map((pin) => pin.at)), { padding: [48, 48], maxZoom: 16 });
    // Only when the caller asks for it, so the map does not jump while the rider moves.
  }, [fitKey]);

  return <div className="map" ref={element} style={{ height }} role="region" aria-label={label} />;
}
