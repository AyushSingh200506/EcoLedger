const mongoose = require('mongoose');
const { LocalModel } = require('./localModel');

const TEMPLATE_MARKERS = ['<username>', '<password>', '<url-encoded-password>', '<cluster-host>'];
const PLACEHOLDER_URI_PREFIXES = ['replace-with-', 'changeme', 'example-'];

function isTestEnvironment() {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidPort(portStr) {
  if (!/^\d+$/.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function isValidHostname(host) {
  if (!host || host.length > 253 || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return false;
  }
  return host.split('.').every((label) => HOST_LABEL_RE.test(label));
}

function isValidHostEntry(entry, { allowPort = true } = {}) {
  if (!entry) return false;

  if (entry.startsWith('[')) {
    const match = entry.match(/^\[([^\]]+)\](?::([^:]*))?$/);
    if (!match) return false;
    const ipv6 = match[1];
    const portStr = match[2];
    if (!ipv6 || !ipv6.includes(':') || !/^[0-9a-fA-F:]+$/.test(ipv6)) {
      return false;
    }
    if (portStr !== undefined) {
      return allowPort && isValidPort(portStr);
    }
    return true;
  }

  const colonIdx = entry.indexOf(':');
  if (colonIdx === -1) {
    return isValidHostname(entry);
  }
  if (!allowPort || entry.indexOf(':', colonIdx + 1) !== -1) {
    return false;
  }
  const host = entry.slice(0, colonIdx);
  const portStr = entry.slice(colonIdx + 1);
  return isValidHostname(host) && isValidPort(portStr);
}

function isValidMongoUri(rawUri) {
  const uri = typeof rawUri === 'string' ? rawUri.trim() : '';
  if (!uri || /\s/.test(uri)) {
    return false;
  }
  const schemeMatch = uri.match(/^(mongodb(?:\+srv)?):\/\/([^/?#]+)(?:[/?#].*)?$/i);
  if (!schemeMatch) {
    return false;
  }
  const isSrv = schemeMatch[1].toLowerCase() === 'mongodb+srv';
  const authority = schemeMatch[2];

  const low = uri.toLowerCase();
  if (
    TEMPLATE_MARKERS.some((marker) => low.includes(marker)) ||
    PLACEHOLDER_URI_PREFIXES.some((prefix) => low.includes(prefix))
  ) {
    return false;
  }

  let hostsPart = authority;
  const firstAt = authority.indexOf('@');
  if (firstAt !== -1) {
    if (authority.indexOf('@', firstAt + 1) !== -1) {
      return false;
    }
    const userinfo = authority.slice(0, firstAt);
    if (!userinfo || userinfo.startsWith(':')) {
      return false;
    }
    hostsPart = authority.slice(firstAt + 1);
  }

  if (!hostsPart) {
    return false;
  }
  const hosts = hostsPart.split(',');
  if (hosts.some((h) => !h)) {
    return false;
  }

  if (isSrv) {
    if (hosts.length !== 1 || hosts[0].startsWith('[') || !hosts[0].includes('.')) {
      return false;
    }
    return isValidHostEntry(hosts[0], { allowPort: false });
  }

  return hosts.every((entry) => isValidHostEntry(entry, { allowPort: true }));
}

function validateConnectTimeoutMs() {
  const raw = process.env.MONGODB_CONNECT_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === '') {
    return 5000;
  }
  const normalized = String(raw).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error('[Config Error] MONGODB_CONNECT_TIMEOUT_MS must be a finite integer >= 100.');
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 100) {
    throw new Error('[Config Error] MONGODB_CONNECT_TIMEOUT_MS must be a finite integer >= 100.');
  }
  return parsed;
}

function resolveDatabaseMode() {
  const isProd = process.env.NODE_ENV === 'production';
  const isTest = isTestEnvironment();
  const uri = typeof process.env.MONGODB_URI === 'string' ? process.env.MONGODB_URI.trim() : '';
  const useInMemory = process.env.USE_IN_MEMORY_DB === 'true';
  const disablePersist = process.env.DISABLE_DB_PERSIST === 'true';

  validateConnectTimeoutMs();

  if (isProd) {
    if (useInMemory) {
      throw new Error(
        '[Config Error] USE_IN_MEMORY_DB=true is not permitted in production. Configure a valid MONGODB_URI.'
      );
    }
    if (disablePersist) {
      throw new Error(
        '[Config Error] DISABLE_DB_PERSIST=true is not permitted in production. Configure a valid MONGODB_URI.'
      );
    }
    if (!uri) {
      throw new Error(
        '[Config Error] MONGODB_URI is required in production. Refusing to fall back to local JSON or in-memory storage.'
      );
    }
    if (!isValidMongoUri(uri)) {
      throw new Error(
        '[Config Error] MONGODB_URI must be a valid non-placeholder mongodb:// or mongodb+srv:// connection string.'
      );
    }
    return 'external';
  }

  if ((useInMemory || disablePersist) && !isTest) {
    throw new Error(
      '[Config Error] In-memory database mode (USE_IN_MEMORY_DB / DISABLE_DB_PERSIST) is permitted only when NODE_ENV=test.'
    );
  }

  if (uri && !useInMemory) {
    if (!isValidMongoUri(uri)) {
      throw new Error(
        '[Config Error] MONGODB_URI must be a valid non-placeholder mongodb:// or mongodb+srv:// connection string.'
      );
    }
    return 'external';
  }

  return 'local';
}

function assertValidDatabaseConfig() {
  return resolveDatabaseMode();
}

function useExternalMongo() {
  return resolveDatabaseMode() === 'external';
}

function extractUniqueIndexes(schema) {
  if (!schema) return [];
  const specs = [];
  if (schema.paths) {
    for (const [field, schemaType] of Object.entries(schema.paths)) {
      if (schemaType?.options?.unique) {
        specs.push({ fields: [field], partialFilter: null });
      }
    }
  }
  if (typeof schema.indexes === 'function') {
    for (const [spec, opts] of schema.indexes()) {
      if (opts?.unique) {
        specs.push({
          fields: Object.keys(spec),
          partialFilter: opts.partialFilterExpression || null,
        });
      }
    }
  }
  return specs;
}

function createModel(name, schema, localValidator = null) {
  if (useExternalMongo()) {
    return mongoose.models[name] || mongoose.model(name, schema);
  }
  return new LocalModel(name, localValidator, { uniqueIndexes: extractUniqueIndexes(schema) });
}

module.exports = {
  createModel,
  useExternalMongo,
  resolveDatabaseMode,
  assertValidDatabaseConfig,
  validateConnectTimeoutMs,
  isValidMongoUri,
  isTestEnvironment,
};
