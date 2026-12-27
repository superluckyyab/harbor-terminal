'use strict';

const { createHash } = require('node:crypto');
const {
  MAX_ENTRIES, bindingFingerprint, emptyStore, findBinding, makeSshEntry, setBinding,
} = require('./onekey-model.cjs');

function passwordProfileName(endpoint) {
  const identity = ['ssh', endpoint.user || '', endpoint.host, String(endpoint.port || ''),
      endpoint.jumpUser || '', endpoint.jumpHost || '', String(endpoint.jumpPort || '')];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 8);
  const host = String(endpoint.host || '').includes(':') ? `[${endpoint.host}]` : String(endpoint.host || '');
  const jumpHost = endpoint.jumpHost
    ? ` via ${endpoint.jumpUser ? `${endpoint.jumpUser}@` : ''}${endpoint.jumpHost}:${endpoint.jumpPort || ''}` : '';
  const name = `${endpoint.user ? `${endpoint.user}@` : ''}${host}:${endpoint.port || ''}${jumpHost}`;
  return name.length <= 64 ? name : `${name.slice(0, 55)}-${hash}`;
}

function passwordBindingName(endpoint) {
  const identity = ['ssh', endpoint.user || '', endpoint.host, String(endpoint.port || ''),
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

// Distinct usernames with a bound, password-carrying SSH credential for this
// endpoint, ignoring the endpoint's own user. Lets a connection that started
// without a username adopt the only remembered sign-in for the host.
function findBoundEndpointUsers(snapshot, endpoint) {
  const store = snapshot?.store;
  if (!store || endpoint.protocol !== 'ssh') return [];
  const users = new Set();
  for (const entry of store.entries) {
    if (entry.kind !== 'ssh' || !entry.user) continue;
    const credential = snapshot.credentials?.find((row) => row.id === entry.id);
    if (!credential?.hasPassword) continue;
    if (findBinding(store, passwordFingerprint({ ...endpoint, user: entry.user })) === entry.id) {
      users.add(entry.user);
    }
  }
  return [...users];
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
    if (endpoint.protocol !== 'ssh') return null;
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
    if (endpoint.protocol !== 'ssh') return null;
    const snap = await store.snapshot();
    if (!owns()) return null;
    // A credential is already bound to this exact endpoint: refresh it in
    // place rather than accumulating duplicate entries on every manual login.
    const bound = findPasswordBinding(snap, endpoint);
    if (bound) {
      await store.save(snap.revision, snap.store, [{ id: bound, password }], owns);
      return owns() ? bound : null;
    }
    if (snap.store?.entries.length >= MAX_ENTRIES) return null;
    const next = snap.store || emptyStore();
    const base = passwordProfileName(endpoint);
    const names = new Set(next.entries.map((row) => row.name.toLowerCase()));
    let name = base, suffix = 2;
    while (names.has(name.toLowerCase())) {
      const tail = ` ${suffix++}`;
      name = `${base.slice(0, 64 - tail.length)}${tail}`;
    }
    const entry = makeSshEntry({ name, user: endpoint.user || '' });
    next.entries.push(entry);
    setBinding(next, passwordFingerprint(endpoint), entry.id);
    await store.save(snap.revision, next, [{ id: entry.id, password }], owns);
    return owns() ? entry.id : null;
  }

  return { bind, save };
}

module.exports = {
  passwordProfileName, passwordFingerprint, findPasswordBinding, findBoundEndpointUsers,
  createPasswordChoiceAttempt, createPasswordVault,
};
