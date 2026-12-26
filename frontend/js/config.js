// The project's own Vercel site has no database, so it uses the API on Render. Every other copy (local, Docker, self-hosted) uses its own address.
if (window.location.hostname === "blueledger-nine.vercel.app") window.__API_BASE__ = "https://blueledger-backend-ihtb.onrender.com";
