// api/index.js — Vercel Node.js serverless wrapper for the Express API factory.
// Does not call app.listen(); Vercel invokes the exported Express app per request.
const app = require("../backend/src/app");

module.exports = app;
