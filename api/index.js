// Keep one request handler for Vercel Functions and a persistent Node server.
const { handler } = require("../server");
module.exports = handler;
