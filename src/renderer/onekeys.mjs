// Renderer facade over the pure OneKey model. The implementation lives in
// core/storage so the encrypted vault and renderer share exactly one schema.

import model from '../core/storage/onekey-model.cjs';

export const ONEKEYS_STORAGE_KEY = model.ONEKEYS_STORAGE_KEY;
export const ONEKEYS_VERSION = model.ONEKEYS_VERSION;
export const MAX_ENTRIES = model.MAX_ENTRIES;
export const MAX_RULES = model.MAX_RULES;
export const MAX_NAME = model.MAX_NAME;
export const MAX_PATTERN = model.MAX_PATTERN;
export const SCAN_BOUND = model.SCAN_BOUND;
export const ARM_TIMEOUT_MS = model.ARM_TIMEOUT_MS;
export const cleanEntryName = model.cleanEntryName;
export const cleanOneKeyUser = model.cleanOneKeyUser;
export const cleanIdentityFile = model.cleanIdentityFile;
export const IDENTITY_SYSTEMS = model.IDENTITY_SYSTEMS;
export const cleanIdentityFiles = model.cleanIdentityFiles;
export const identityFor = model.identityFor;
export const cleanPattern = model.cleanPattern;
export const makeSshEntry = model.makeSshEntry;
export const makeAccountEntry = model.makeAccountEntry;
export const entryKindFor = model.entryKindFor;
export const entryCompatible = model.entryCompatible;
export const bindingFingerprint = model.bindingFingerprint;
export const sanitizeStore = model.sanitizeStore;
export const emptyStore = model.emptyStore;
export const loadOneKeys = model.loadOneKeys;
export const saveOneKeys = model.saveOneKeys;
export const findBinding = model.findBinding;
export const setBinding = model.setBinding;
export const createMatcher = model.createMatcher;
