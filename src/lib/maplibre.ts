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

/** Attribution obligatoire des données. */
export const MAP_ATTRIBUTION =
  '© <a href="https://openfreemap.org" target="_blank" rel="noreferrer">OpenFreeMap</a> © <a href="https://openmaptiles.org" target="_blank" rel="noreferrer">OpenMapTiles</a> — données <a href="https://openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>';
