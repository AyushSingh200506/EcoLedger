const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'ecoledger-db.json');

// Global store across all collections
const collections = new Map();

function isDiskPersistenceDisabled() {
  if (process.env.NODE_TEST_CONTEXT) {
    return process.env.DISABLE_DB_PERSIST !== 'false';
  }
  return process.env.NODE_ENV === 'test' && process.env.DISABLE_DB_PERSIST !== 'false';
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
  if (!fs.existsSync(targetFile)) return;
  try {
    const rawText = fs.readFileSync(targetFile, 'utf-8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(rawText);
    if (!raw || Array.isArray(raw) || typeof raw !== 'object' ||
        Object.values(raw).some(docs => !Array.isArray(docs) ||
          docs.some(doc => !doc || Array.isArray(doc) || typeof doc !== 'object' ||
            typeof doc._id !== 'string' || !doc._id))) {
      throw new Error('Invalid local database structure');
    }
    // Validate the complete snapshot before replacing any live collection.
    collections.clear();
    for (const [name, docs] of Object.entries(raw)) {
      collections.set(name, docs);
    }
    console.log(`[LocalDB] Loaded persisted database from ${targetFile}`);
  } catch (err) {
    console.error('[LocalDB] Could not load persisted DB:', err.message);
    throw err;
  }
}

function saveToDisk() {
  if (isDiskPersistenceDisabled()) return;
  const targetFile = getDbFilePath();
  const targetDir = path.dirname(targetFile);
  const temporaryFile = `${targetFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const obj = {};
    for (const [name, docs] of collections.entries()) {
      obj[name] = docs;
    }
    fs.writeFileSync(temporaryFile, JSON.stringify(obj, null, 2), { flag: 'wx' });
    const descriptor = fs.openSync(temporaryFile, 'r+');
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temporaryFile, targetFile);
  } catch (err) {
    try { fs.unlinkSync(temporaryFile); } catch (_) { /* Preserve the original failure. */ }
    console.error('[LocalDB] Failed to persist DB:', err.message);
    throw err;
  }
}

// All local writes execute synchronously within one process. Restore the complete
// in-memory snapshot when validation or persistence fails before acknowledgement.
function mutateAtomically(operation) {
  const before = new Map([...collections].map(([name, docs]) => [name, clone(docs)]));
  try { return operation(); } catch (error) {
    collections.clear();
    for (const [name, docs] of before) collections.set(name, docs);
    throw error;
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

const SUPPORTED_OPERATORS = new Set(['$in', '$nin', '$ne', '$gt', '$gte', '$lt', '$lte', '$exists', '$type']);

function toComparable(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return v;
}

function matchesQuery(doc, query) {
  if (!query || Object.keys(query).length === 0) return true;
  for (const [key, cond] of Object.entries(query)) {
    const val = getByPath(doc, key);
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      const ops = Object.keys(cond);
      const hasDollar = ops.some((k) => k.startsWith('$'));
      if (hasDollar) {
        for (const op of ops) {
          if (!SUPPORTED_OPERATORS.has(op)) throw new TypeError(`Unsupported query operator ${op}`);
        }
        if ('$in' in cond) {
          if (!Array.isArray(cond.$in)) throw new TypeError('$in requires an array');
          const list = cond.$in.map((x) => String(x));
          if (!list.includes(String(val))) return false;
        }
        if ('$nin' in cond) {
          if (!Array.isArray(cond.$nin)) throw new TypeError('$nin requires an array');
          const list = cond.$nin.map((x) => String(x));
          if (list.includes(String(val))) return false;
        }
        if ('$ne' in cond) {
          if (String(val) === String(cond.$ne)) return false;
        }
        if ('$exists' in cond) {
          const exists = val !== undefined;
          if (Boolean(cond.$exists) !== exists) return false;
        }
        if ('$type' in cond) {
          if (!['string', 'number', 'bool'].includes(cond.$type)) throw new TypeError('Unsupported $type operand');
          if (cond.$type === 'string' && typeof val !== 'string') return false;
          if (cond.$type === 'number' && typeof val !== 'number') return false;
          if (cond.$type === 'bool' && typeof val !== 'boolean') return false;
        }
        if ('$gt' in cond || '$gte' in cond || '$lt' in cond || '$lte' in cond) {
          if (val === undefined || val === null) return false;
          const cv = toComparable(val);
          if ('$gt' in cond && !(cv > toComparable(cond.$gt))) return false;
          if ('$gte' in cond && !(cv >= toComparable(cond.$gte))) return false;
          if ('$lt' in cond && !(cv < toComparable(cond.$lt))) return false;
          if ('$lte' in cond && !(cv <= toComparable(cond.$lte))) return false;
        }
      } else if (String(val) !== String(cond)) {
        return false;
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

// JSON has no Date type. Restore only canonical serialized PassportLink
// expiries on reads; leave all other values for the caller to reject.
function restoreLocalReadDates(modelName, doc) {
  if (modelName !== 'PassportLink' || !doc || typeof doc.expiresAt !== 'string') return doc;
  const value = doc.expiresAt;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return doc;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toISOString() === value) doc.expiresAt = date;
  return doc;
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
      const result = item && !this._lean ? this.model._wrapDoc(item) : item;
      return restoreLocalReadDates(this.model.name, result);
    }
    return results.map((d) => restoreLocalReadDates(
      this.model.name, this._lean ? d : this.model._wrapDoc(d)
    ));
  }

  then(resolve, reject) {
    return this.exec().then(resolve, reject);
  }
}

class LocalModel {
  constructor(name, validatorFn = null, options = {}) {
    this.name = name;
    this.validatorFn = validatorFn;
    this.uniqueIndexes = Array.isArray(options.uniqueIndexes) ? options.uniqueIndexes : [];
  }

  _assertUnique(doc, ignoreId = null) {
    const list = getCollection(this.name);
    for (const spec of [{ fields: ['_id'] }, ...this.uniqueIndexes]) {
      const { fields, partialFilter } = spec;
      if (partialFilter && !matchesQuery(doc, partialFilter)) continue;
      const values = fields.map((f) => getByPath(doc, f));
      if (values.some((v) => v === undefined || v === null || v === '')) continue;

      for (const existing of list) {
        if (ignoreId !== null && String(existing._id) === String(ignoreId)) continue;
        if (partialFilter && !matchesQuery(existing, partialFilter)) continue;
        const match = fields.every((f, idx) => {
          const ev = getByPath(existing, f);
          return ev !== undefined && ev !== null && String(ev) === String(values[idx]);
        });
        if (match) {
          const err = new Error(`E11000 duplicate key error collection: ${this.name} index: ${fields.join('_')}`);
          err.code = 11000;
          err.status = 409;
          throw err;
        }
      }
    }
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
    let loadedV = raw.__v ?? 0;
    doc.save = async function save() {
      return mutateAtomically(() => {
      if (model.validatorFn) model.validatorFn(doc);
      doc.updatedAt = new Date().toISOString();
      const list = getCollection(model.name);
      const idx = list.findIndex((d) => String(d._id) === String(doc._id));
      const clean = clone(doc);
      delete clean.save;
      if (idx >= 0) {
        const currentV = list[idx].__v ?? 0;
        if (currentV !== loadedV) {
          const conflict = new Error('Concurrent modification conflict');
          conflict.status = 409;
          throw conflict;
        }
        model._assertUnique(clean, doc._id);
        clean.__v = loadedV + 1;
        list[idx] = clean;
      } else {
        const conflict = new Error('Concurrent modification conflict: document was deleted');
        conflict.status = 409;
        throw conflict;
      }
      saveToDisk();
      loadedV = clean.__v;
      doc.__v = clean.__v;
      return doc;
      });
    };
    return doc;
  }

  _prepareNew(input) {
    const now = new Date().toISOString();
    const doc = {
      _id: input._id ? String(input._id) : generateObjectId(),
      ...clone(input),
      __v: input.__v ?? 0,
      createdAt: input.createdAt || now,
      updatedAt: now,
    };
    if (this.validatorFn) this.validatorFn(doc);
    return doc;
  }

  create(input) {
    const doc = this._prepareNew(input);
    this._assertUnique(doc);
    getCollection(this.name).push(doc);
    saveToDisk();
    return this._wrapDoc(doc);
  }

  insertMany(inputs) {
    const list = getCollection(this.name);
    const created = [];
    for (const i of inputs) {
      const doc = this._prepareNew(i);
      this._assertUnique(doc);
      for (const prev of created) {
        // Check against earlier items in the same insertMany batch
        const listRef = list;
        listRef.push(prev);
        try {
          this._assertUnique(doc);
        } finally {
          listRef.pop();
        }
      }
      created.push(doc);
    }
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

  findOneAndUpdate(query, update, opts = {}) {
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
      this._assertUnique(created);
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
    updated.__v = (list[idx].__v ?? 0) + 1;
    if (this.validatorFn) this.validatorFn(updated);
    this._assertUnique(updated, updated._id);
    list[idx] = updated;
    saveToDisk();
    return this._wrapDoc(updated);
  }

  updateMany(query = {}, update = {}) {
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
      updated.__v = (list[i].__v ?? 0) + 1;
      if (this.validatorFn) this.validatorFn(updated);
      this._assertUnique(updated, updated._id);
      list[i] = updated;
      modifiedCount += 1;
    }

    if (modifiedCount > 0) saveToDisk();
    return { modifiedCount };
  }

  findOneAndDelete(query) {
    const list = getCollection(this.name);
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx < 0) return null;
    const [removed] = list.splice(idx, 1);
    saveToDisk();
    return this._wrapDoc(removed);
  }

  deleteOne(query) {
    const list = getCollection(this.name);
    const idx = list.findIndex((d) => matchesQuery(d, query));
    if (idx < 0) return { deletedCount: 0 };
    list.splice(idx, 1);
    saveToDisk();
    return { deletedCount: 1 };
  }

  deleteMany(query = {}) {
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

// Keep the public Promise API, but perform validation, mutation and rollback
// before yielding so concurrent callers cannot observe a failed write.
for (const method of ['create', 'insertMany', 'findOneAndUpdate', 'updateMany',
  'findOneAndDelete', 'deleteOne', 'deleteMany']) {
  const operation = LocalModel.prototype[method];
  LocalModel.prototype[method] = async function (...args) {
    return mutateAtomically(() => operation.apply(this, args));
  };
}

module.exports = {
  LocalModel,
  loadFromDisk,
  saveToDisk,
  clearLocalDb,
  getDbFilePath,
  isDiskPersistenceDisabled,
};
