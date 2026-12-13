const express = require("express");

const router = express.Router();

router.get("/robots.txt", (req, res) => {

  res.type("text/plain");

  res.send(
`User-agent: *
Allow: /
Disallow: /admin/

Sitemap: https://dailyjobopenings.online/sitemap.xml`
  );

});

module.exports = router;