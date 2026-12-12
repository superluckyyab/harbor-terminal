'use strict';

module.exports = {
  coordinator: require('./coordinator.cjs'),
  modem: require('./modem/protocol.cjs'),
  sftp: {
    client: require('./sftp/client.cjs'),
    drop: require('./sftp/drop.cjs'),
  },
  scp: {
    client: require('./scp/client.cjs'),
  },
  zmodem: {
    stream: require('./zmodem/stream.cjs'),
    download: require('./zmodem/download.cjs'),
    exec: require('./zmodem/exec.cjs'),
    ssh: require('./zmodem/ssh.cjs'),
  },
};
