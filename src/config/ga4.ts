import { env } from "./env.js";

export const ga4Config = {
  measurementId: env.GA4_MEASUREMENT_ID || process.env.GA4_MEASUREMENT_ID || "",
  apiSecret: env.GA4_API_SECRET || process.env.GA4_API_SECRET || "",
  endpoint: "https://www.google-analytics.com/mp/collect",
  debugEndpoint: "https://www.google-analytics.com/debug/mp/collect",
};

export function isGa4Configured(): boolean {
  return Boolean(ga4Config.measurementId && ga4Config.apiSecret);
}
