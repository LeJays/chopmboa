/**
 * Configuration commune de la carte MapLibre.
 * Les tuiles vectorielles viennent d'OpenFreeMap : gratuit, sans clé API, sans limite.
 * Données OpenStreetMap (© OpenMapTiles, OpenFreeMap).
 */
import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";

setWorkerUrl(workerUrl);

/** Style clair et lisible, proche des cartes de livraison classiques. */
export const MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Attribution minimale (licence OpenStreetMap). */
export const MAP_ATTRIBUTION = '© <a href="https://openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>';
