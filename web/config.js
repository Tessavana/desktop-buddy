// Cloudflare Worker base URL (no trailing slash).
const API_BASE =
  (typeof window !== "undefined" && window.__API_BASE__) ||
  "https://desktop-buddy-api.taco-buddy.workers.dev";
