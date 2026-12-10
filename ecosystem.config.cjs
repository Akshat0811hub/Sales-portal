// PM2 configuration for Hostinger KVM VPS (single fork process for safe file or remote DB mode).
module.exports = {
  apps: [
    {
      name: "orbit-sales-crm",
      script: "server.js",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "400M",
      env_production: {
        NODE_ENV: "production",
        HOST: "0.0.0.0",
        PORT: 3100,
      },
    },
  ],
};
