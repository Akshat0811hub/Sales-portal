(function (root) {
  const pages = Object.freeze({
    Overview: "/",
    Leads: "/leads",
    Recruitment: "/recruitment",
    BGV: "/bgv",
    "Website Leads": "/website-leads",
    Pipeline: "/pipeline",
    "Follow-ups": "/follow-ups",
    Team: "/team",
    Activity: "/activity",
  });
  const aliases = Object.freeze({
    "/sales": "/",
    "/admin": "/",
    "/index.html": "/",
  });
  const normalize = (pathname) => pathname.replace(/\/+$/, "") || "/";
  const pageFor = (pathname) => {
    const normalized = normalize(pathname);
    const canonical = aliases[normalized] || normalized;
    return Object.keys(pages).find((name) => pages[name] === canonical);
  };
  const routes = Object.freeze({ pages, aliases, normalize, pageFor });
  if (typeof module === "object" && module.exports) module.exports = routes;
  else root.CRM_ROUTES = routes;
})(globalThis);
