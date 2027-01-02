// backend/src/routes/index.js — REST API. Role summary:
//   PUBLIC            /public/*, /config, /carbon/methodology, /chain/status, /auth/login|register
//   FIELD_USER        create/edit/submit records and evidence for own organization's projects; transfer/retire own credits
//   VERIFIER          review evidence, start review, verify / reject / request revision, carbon assessment
//   NCCR_ADMIN        projects, users, organizations, chain roles, approve and issue credits, audit, system status
const router = require("express").Router();

// The order matters: a fixed path must be registered before a path with a parameter that would also match it.
for (const part of [
  require("./auth"),
  require("./public"),
  require("./projects"),
  require("./records"),
  require("./credits"),
  require("./admin"),
])
  router.use(part);

module.exports = router;
