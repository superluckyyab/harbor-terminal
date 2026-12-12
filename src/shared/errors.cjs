'use strict';

// Stable machine-readable error codes for IPC and core boundaries. Human
// messages stay local to the throwing module; these codes are contracts.
module.exports = Object.freeze({
  INVALID_INPUT: 'EINVAL',
  AUTH_FAILED: 'EAUTH',
  TIMEOUT: 'ETIMEOUT',
  CANCELED: 'ECANCELED',
  REJECTED: 'EREJECTED',
  UNAVAILABLE: 'EUNAVAILABLE',
  NOT_FOUND: 'ENOTFOUND',
  BUSY: 'EBUSY',
  CORRUPT_STORE: 'ECORRUPTSTORE',
  OUTCOME_UNKNOWN: 'EOUTCOMEUNKNOWN',
});
