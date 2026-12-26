// Runtime API origin for the hosted Vercel frontend.
// Local development and local E2E runs stay on same-origin /api (backend CSP uses connect-src 'self').
(function () {
  const host = typeof window !== "undefined" ? window.location.hostname : "";
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
    window.__API_BASE__ = "https://blueledger-backend-ihtb.onrender.com";
  }
})();
