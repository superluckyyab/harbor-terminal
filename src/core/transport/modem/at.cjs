'use strict';

// Serial line initialization parameters shared by modem-style serial ports.
function serialLineOptions(descriptor) {
  return {
    path: descriptor.path,
    baudRate: descriptor.baudRate,
    dataBits: descriptor.dataBits,
    stopBits: descriptor.stopBits,
    parity: descriptor.parity,
    rtscts: descriptor.rtscts === true,
    xon: descriptor.xon === true,
    xoff: descriptor.xoff === true,
    autoOpen: false,
  };
}

module.exports = { serialLineOptions };
