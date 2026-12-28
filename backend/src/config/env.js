const path = require('path');
const dotenv = require('dotenv');

const BACKEND_ENV_PATH = path.resolve(__dirname, '..', '..', '.env');
const ROOT_ENV_PATH = path.resolve(__dirname, '..', '..', '..', '.env');

/**
 * Load environment files with deterministic precedence regardless of working directory:
 * existing process.env > backend/.env > project-root .env.
 */
function loadEnvFiles(envPaths = [BACKEND_ENV_PATH, ROOT_ENV_PATH]) {
  for (const envPath of envPaths) {
    dotenv.config({ path: envPath, override: false });
  }
}

module.exports = {
  BACKEND_ENV_PATH,
  ROOT_ENV_PATH,
  loadEnvFiles,
};
