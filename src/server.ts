import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
createApp(config, true).listen(config.PORT, config.BIND_ADDRESS, () => {
  console.log(`pumpfun-deployer listening on ${config.BIND_ADDRESS}:${config.PORT}`);
});
