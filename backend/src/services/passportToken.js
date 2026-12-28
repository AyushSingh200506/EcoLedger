const crypto = require('node:crypto');

const LEGACY_TOKEN = /^[a-f0-9]{48}$/;
const TOKEN_HASH = /^[a-f0-9]{64}$/;

function hashShareToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

// Transitional read only. Never query a stored digest as a bearer token.
async function findPassportLinkByToken(Model, token, scope = {}, { lean = false } = {}) {
  const find = (value) => {
    const query = Model.findOne({ ...scope, token: value });
    return lean ? query.lean() : query;
  };
  const digest = hashShareToken(token);
  let link = await find(digest);
  if (!link && typeof token === 'string' && LEGACY_TOKEN.test(token)) {
    link = await find(token);
    // A migration may have moved the record between the two reads.
    if (!link) link = await find(digest);
  }
  return link;
}

module.exports = { hashShareToken, findPassportLinkByToken, LEGACY_TOKEN, TOKEN_HASH };
