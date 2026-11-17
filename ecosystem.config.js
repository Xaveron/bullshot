// pm2 config for running the bot on a server: pm2 start ecosystem.config.js
// Settings come from .env; RUN_MODE must be set there (e.g. RUN_MODE=5).
module.exports = {
  apps: [{
    name: 'bullshot',
    script: 'bullshot.js',
    cwd: __dirname,
    autorestart: true,       // restart after a crash
    restart_delay: 60000,    // wait 1 min before restarting
    max_restarts: 50,
    kill_timeout: 5000,
    time: true,              // pm2 timestamps in logs
    env: { LOG_TIMESTAMPS: '0' }, // pm2 already adds timestamps
  }],
};
