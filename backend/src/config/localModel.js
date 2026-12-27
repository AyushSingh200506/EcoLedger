const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'ecoledger-db.json');

// Global store across all collections
const collections = new Map();

function isDiskPersistenceDisabled() {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.DISABLE_DB_PERSIST === 'true' ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  );
}

function getDbFilePath() {
  return process.env.LOCAL_DB_FILE ? path.resolve(process.env.LOCAL_DB_FILE) : DB_FILE;
}

function generateObjectId() {
  return crypto.randomBytes(12).toString('hex');
}

function getCollection(name) {
  if (!collections.has(name)) {
    collections.set(name, []);
  }
  return collections.get(name);
}

function loadFromDisk() {
  if (isDiskPersistenceDisabled()) return;
  const targetFile = getDbFilePath();
  try {
    if (fs.existsSync(targetFile)) {
      const raw = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
      for (const [name, docs] of Object.entries(raw)) {
        collections.set(name, docs);
      }
      console.log(`[LocalDB] Loaded persisted database from ${targetFile}`);
    }
  } catch (err) {
    console.warn('[LocalDB] Could not load persisted DB, starting fresh:', err.message);
  }
}

function saveToDisk() {
  if (isDiskPersistenceDisabled()) return;
  const targetFile = getDbFilePath();
  const targetDir = path.dirname(targetFile);
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const obj = {};
    for (const [name, docs] of collections.entries()) {
      obj[name] = docs;
    }
    fs.writeFileSync(targetFile, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.warn('[LocalDB] Failed to persist DB:', err.message);
  }
}

function clearLocalDb() {
  collections.clear();
}

function getByPath(obj, dotPath) {
  return dotPath.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setByPath(obj, dotPath, value) {
  const parts = dotPath.split('.');
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (curr[parts[i]] == null || typeof curr[parts[i]] !== 'object') {
      curr[parts[i]] = {};
    }
    curr = curr[parts[i]];
  }
  curr[parts[parts.length - 1]] = value;
}

function matchesQuery(doc, query) {
  if (!query || Object.keys(query).length === 0) return true;
  for (const [key, cond] of Object.entries(query)) {
    const val = getByPath(doc, key);
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond) {
        const list = cond.$in.map((x) => String(x));
        if (!list.includes(String(val))) return false;
      }
      if ('$ne' in cond) {
        if (String(val) === String(cond.$ne)) return false;
      }
    } else {
      if (val === undefined || val === null) {
        if (cond !== null && cond !== undefined) return false;
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
  }
  return true;
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

class LocalQuery {
  constructor(model, mode, queryObj) {
    this.model = model;
    this.mode = mode; // 'many' | 'one'
    this.queryObj = queryObj || {};
    this._sort = null;
    this._limit = null;
    this._select = null;
    this._populates = [];
    this._lean = false;
  }

  sort(spec) {
    this._sort = spec;
    return this;
  }

  limit(n) {
    this._limit = n;
    return this;
  }

  select(fields) {
    this._select = fields;
    return this;
  }

  populate(field) {
    this._populates.push(field);
    return this;
  }

  lean() {
    this._lean = true;
    return this;
  }

  _applySelect(doc) {
    if (!this._select) return doc;
    const parts = this._select.trim().split(/\s+/);
    const exclude = parts.every((p) => p.startsWith('-'));
    if (exclude) {
      const copy = { ...doc };
      for (const p of parts) delete copy[p.slice(1)];
      return copy;
    }
    const picked = { _id: doc._id };
    for (const p of parts) {
      if (p in doc) picked[p] = doc[p];
    }
    return picked;
  }

  _applyPopulate(doc) {
    for (const field of this._populates) {
      const refId = doc[field];
      if (!refId) continue;
      // Map known reference field names to collection names
      const refModelMap = {
        activityId: 'Activity',
        organizationId: 'Organization',
        documentId: 'Document',
        recommendationId: 'Recommendation',
        userId: 'User',
      };
      const targetName = refModelMap[field];
      if (targetName && collections.has(targetName)) {
        const target = collections.get(targetName).find((d) => String(d._id) === String(refId));
        if (target) doc[field] = clone(target);
      }
    }
    return doc;
  }

  async exec() {
    const list = getCollection(this.model.name);
    let results = list.filter((d) => matchesQuery(d, this.queryObj)).map(clone);

    if (this._sort) {
      const entries = Object.entries(this._sort);
      results.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = a[field];
          const bv = b[field];
          if (av === bv) continue;
          if (av == null) return 1;
          if (bv == null) return -1;
          const cmp = av > bv ? 1 : -1;
          return dir < 0 ? -cmp : cmp;
        }
        return 0;
      });
    }

    if (this._limit !== null && this.mode === 'many') {
      results = results.slice(0, this._limit);
    }

    results = results.map((d) => this._applyPopulate(this._applySelect(d)));

    if (this.mode === 'one') {
      const item = results[0] || null;
      return item && !this._lean ? this.model._wrapDoc(item) : item;
    }
    return this._lean ? results : results.map((d) => this.model._wrapDoc(d));
  }

  then(resolve, reject) {
    return this.exec().then(resolve, reject);
  }
}

class LocalModel {
  constructor(name, validatorFn = null) {
    this.name = name;
    this.validatorFn = validatorFn;
  }

  // Inspect raw identities before the ordinary query's string coercion.
  findRejectionEvidence(organizationId, documentId) {
    if (this.name !== 'AuditLog') throw new Error('AuditLog model required');
    const contains = (value, expected) => value === expected ||
      (Array.isArray(value) && value.some(item => contains(item, expected)));
    const entries = [];
    for (const entry of getCollection(this.name)) {
      if (contains(entry.organizationId, organizationId) && contains(entry.entityId, documentId) &&
          contains(entry.action, 'DOCUMENT_REJECTED') && contains(entry.entityType, 'Document')) {
        entries.push(clone(entry));
        if (entries.length === 101) break;
      }
    }
    return entries;
  }

  _wrapDoc(raw) {
    const model = this;
    const doc = clone(raw);
    doc.save = async function save() {
      if (model.validatorFn) model.validatorFn(doc);
      doc.updatedAt = new Date().toISOString();
      const list = getCollection(model.name);
      const idx = list.findIndex((d) => String(d._id) === String(doc._id));
      const clean = clone(doc);
      delete clean.save;
      if (idx >= 0) list[idx] = clean;
      else list.push(clean);
      saveToDisk();
      return doc;
    };
    return doc;
  }

  _prepareNew(input) {
    const now = new Date().toISOString();
    const doc = {
      _id: input._id ? String(input._id) : generateObjectId(),
      ...clone(input),
      createdAt: input.createdAt || now,
      updatedAt: now,
    };
    if (this.validatorFn) this.validatorFn(doc);
    return doc;
  }

  async create(input) {
    const doc = this._prepareNew(input);
    getCollection(this.name).push(doc);
    saveToDisk();
    return this._wrapDoc(doc);
  }

  async insertMany(inputs) {
    const list = getCollection(this.name);
    const created = inputs.map((i) => this._prepareNew(i));
    list.push(...created);
    saveToDisk();
    return created.map((d) => this._wrapDoc(d));
  }

  find(query = {}) {
    return new LocalQuery(this, 'many', query);
  }

  findOne(query = {}) {
    return new LocalQuery(this, 'one', query);
  }

  findById(id) {
    if (!id) return new LocalQuery(this, 'one', { _id: '__none__' });
    return new LocalQuery(this, 'one', { _id: String(id) });
  }

  async findByIdAndUpdate(id, update, opts = {}) {
    return this.findOneAndUpdate({ _id: String(id) }, update, opts);
  }

  async findOneAndUpdate(query, update, opts = {}) {
    const list = getCollection(this.name);
    const idx = list.findIndex((d) => matchesQuery(d, query));
    const cleanUpdate = update.$set ? { ...update.$set } : { ...update };
    delete cleanUpdate.$set;

    if (idx < 0) {
      if (!opts.upsert) return null;
      const base = { ...query, ...cleanUpdate };
      for (const [k, v] of Object.entries(cleanUpdate)) {
        if (k.includes('.')) setByPath(base, k, v);
      }
      const created = this._prepareNew(base);
      list.push(created);
      saveToDisk();
      return this._wrapDoc(created);
    }

    const updated = clone(list[idx]);
    for (const [k, v] of Object.entries(cleanUpdate)) {
      if (k.includes('.')) setByPath(updated, k, v);
      else updated[k] = v;
    }
    updated.updatedAt = new Date().toISOString();
    if (this.validatorFn) this.validatorFn(updated);
    list[idx] = updated;
    saveToDisk();
    return this._wrapDoc(updated);
  }

  async updateMany(query = {}, update = {}) {
    const list = getCollection(this.name);
    const cleanUpdate = update.$set ? { ...update.$set } : { ...update };
    delete cleanUpdate.$set;
    let modifiedCount = 0;

    for (let i = 0; i < list.length; i += 1) {
      if (!matchesQuery(list[i], query)) continue;
      const updated = clone(list[i]);
      for (const [k, v] of Object.entries(cleanUpdate)) {
        if (k.includes('.')) setByPath(updated, k, v);
        else updated[k] = v;
      }
      updated.updatedAt = new Date().toISOString();
      if (this.validatorFn) this.validatorFn(updated);
      list[i] = updated;
      modifiedCount += 1;
    }

    if (modifiedCount > 0) saveToDisk();
    return { modifiedCount };
  }

  async findOneAndDelete(query) {
    const list = getCollection(this.name);
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx < 0) return null;
    const [removed] = list.splice(idx, 1);
    saveToDisk();
    return this._wrapDoc(removed);
  }

  async deleteOne(query) {
    const list = getCollection(this.name);
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx < 0) return { deletedCount: 0 };
    list.splice(idx, 1);
    saveToDisk();
    return { deletedCount: 1 };
  }

  async deleteMany(query = {}) {
    const list = getCollection(this.name);
    const before = list.length;
    const kept = list.filter((d) => !matchesQuery(d, query));
    collections.set(this.name, kept);
    saveToDisk();
    return { deletedCount: before - kept.length };
  }

  async countDocuments(query = {}) {
    const list = getCollection(this.name);
    return list.filter((d) => matchesQuery(d, query)).length;
  }
}

module.exports = {
  LocalModel,
  loadFromDisk,
  saveToDisk,
  clearLocalDb,
};
