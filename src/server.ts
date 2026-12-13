import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
createApp(config, true).listen(config.PORT, () => {
  console.log(`pumpfun-deployer listening on port ${config.PORT}`);
});
