'use strict';

const { createHash } = require('node:crypto');
const {
  MAX_ENTRIES, bindingFingerprint, emptyStore, findBinding, makeSshEntry, setBinding,
} = require('./onekey-model.cjs');

function passwordProfileName(endpoint) {
  const identity = endpoint.protocol === 'serial'
    ? ['serial', endpoint.path]
    : ['ssh', endpoint.user || '', endpoint.host, String(endpoint.port || ''),
      endpoint.jumpUser || '', endpoint.jumpHost || '', String(endpoint.jumpPort || '')];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 8);
  if (endpoint.protocol === 'serial') {
    const path = String(endpoint.path || '');
    return path.length <= 64 ? path : `${path.slice(0, 55)}-${hash}`;
  }
  const host = String(endpoint.host || '').includes(':') ? `[${endpoint.host}]` : String(endpoint.host || '');
  const jumpHost = endpoint.jumpHost
    ? ` via ${endpoint.jumpUser ? `${endpoint.jumpUser}@` : ''}${endpoint.jumpHost}:${endpoint.jumpPort || ''}` : '';
  const name = `${endpoint.user ? `${endpoint.user}@` : ''}${host}:${endpoint.port || ''}${jumpHost}`;
  return name.length <= 64 ? name : `${name.slice(0, 55)}-${hash}`;
}

function passwordBindingName(endpoint) {
  const identity = endpoint.protocol === 'serial'
    ? ['serial', endpoint.path]
    : ['ssh', endpoint.user || '', endpoint.host, String(endpoint.port || ''),
      endpoint.jumpUser || '', endpoint.jumpHost || '', String(endpoint.jumpPort || '')];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
  return `Harbor password binding ${hash}`;
}

function passwordFingerprint(endpoint) {
  return bindingFingerprint(passwordBindingName(endpoint), endpoint.protocol, {
    host: endpoint.host || '', port: String(endpoint.port || ''), path: endpoint.path || '',
    jumpHost: endpoint.jumpHost || '', jumpPort: String(endpoint.jumpPort || ''),
  });
}

function findPasswordBinding(snapshot, endpoint) {
  const store = snapshot?.store;
  if (!store) return null;
  const id = findBinding(store, passwordFingerprint(endpoint));
  const entry = store.entries.find((row) => row.id === id && row.kind === 'ssh');
  const credential = snapshot.credentials?.find((row) => row.id === id);
  return entry && credential?.hasPassword ? id : null;
}

function createPasswordChoiceAttempt(onReady) {
  let choice = null;
  const clear = () => {
    choice?.password?.fill(0);
    choice = null;
  };
  return {
    select(value) {
      clear();
      if (value?.remember !== true) return;
      if (value.kind === 'manual' && typeof value.password === 'string') {
        choice = { ...value, password: Buffer.from(value.password) };
      } else if (value.kind === 'onekey' && typeof value.oneKeyId === 'string') {
        choice = { ...value };
      }
    },
    reject: clear,
    clear,
    ready() {
      if (!choice) return Promise.resolve();
      const selected = choice;
      choice = null;
      return Promise.resolve(onReady(selected)).finally(() => selected.password?.fill(0));
    },
  };
}

function createPasswordVault({ store, owns }) {
  async function bind(endpoint, id) {
    const snap = await store.snapshot();
    if (!owns()) return null;
    const entry = snap.store?.entries.find((row) => row.id === id && row.kind === 'ssh');
    const credential = snap.credentials.find((row) => row.id === id);
    if (!entry || !credential?.hasPassword) return null;
    const next = snap.store || emptyStore();
    setBinding(next, passwordFingerprint(endpoint), id);
    await store.save(snap.revision, next, [], owns);
    return owns() ? id : null;
  }

  async function save(endpoint, password) {
    const snap = await store.snapshot();
    if (!owns() || snap.store?.entries.length >= MAX_ENTRIES) return null;
    const next = snap.store || emptyStore();
    const base = passwordProfileName(endpoint);
    const names = new Set(next.entries.map((row) => row.name.toLowerCase()));
    let name = base, suffix = 2;
    while (names.has(name.toLowerCase())) {
      const tail = ` ${suffix++}`;
      name = `${base.slice(0, 64 - tail.length)}${tail}`;
    }
    const entry = makeSshEntry({ name, user: endpoint.protocol === 'ssh' ? endpoint.user || '' : '' });
    next.entries.push(entry);
    setBinding(next, passwordFingerprint(endpoint), entry.id);
    await store.save(snap.revision, next, [{ id: entry.id, password }], owns);
    return owns() ? entry.id : null;
  }

  return { bind, save };
}

module.exports = {
  passwordProfileName, passwordFingerprint, findPasswordBinding,
  createPasswordChoiceAttempt, createPasswordVault,
};
