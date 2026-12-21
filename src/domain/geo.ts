import { config } from "../config.js";

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.968, lng: 77.5871 },
  Mumbai: { lat: 19.059, lng: 72.8782 },
  Delhi: { lat: 28.6225, lng: 77.2146 },
  Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Chennai: { lat: 13.0689, lng: 80.2747 },
  Pune: { lat: 18.5116, lng: 73.8745 },
};
export const CITIES = Object.keys(CITY_CENTERS);

const ALIASES: Record<string, string> = {
  bangalore: "Bengaluru", bengaluru: "Bengaluru", blr: "Bengaluru",
  mumbai: "Mumbai", bombay: "Mumbai",
  delhi: "Delhi", "new delhi": "Delhi", ncr: "Delhi",
  hyderabad: "Hyderabad", hyd: "Hyderabad",
  chennai: "Chennai", madras: "Chennai",
  pune: "Pune", poona: "Pune",
};
export function normalizeCity(input: string | undefined | null): string | null {
  if (!input) return null;
  return ALIASES[input.trim().toLowerCase()] ?? null;
}

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371, p = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * p) / 2) ** 2 + Math.cos(aLat * p) * Math.cos(bLat * p) * Math.sin(((bLng - aLng) * p) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Minutes a rider needs for `km`: fixed handoff + distance * pace. */
export function travelMinutes(km: number): number {
  return Math.ceil(config.travelHandoffMin + km * config.travelMinPerKm);
}
/** Delivery ETA = prep time + distance-based travel time. */
export function etaMinutes(prepMinutes: number, km: number): number {
  return prepMinutes + travelMinutes(km);
}
